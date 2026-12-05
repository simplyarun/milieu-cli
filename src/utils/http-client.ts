import type {
  ScanRequestSummary,
  ScanOptions,
} from "../core/types.js";
import type { HttpFailure, HttpResponse, HttpSuccess } from "./http-types.js";
import { validateDns, type DnsCache } from "./ssrf.js";
import { readBodyBytes, readBodyStream } from "./response-body.js";
import { MAX_URL_LENGTH, parseHttpUrl, resolveRedirectUrl } from "./url.js";
import { getVersion } from "../core/version.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { Agent, fetch as undiciFetch } from "undici";
import type { Headers, RequestInit as UndiciRequestInit, Response } from "undici";
import type { LookupFunction } from "node:net";

/** Return only addresses from the validated DNS answer, including family fallback. */
export function pinnedLookup(addresses: readonly string[]): LookupFunction {
  const records = addresses.map(address => ({ address, family: address.includes(":") ? 6 : 4 }));
  return (_hostname, options, callback) => {
    if (options.all) callback(null, records);
    else callback(null, records[0].address, records[0].family);
  };
}

export interface HttpBytesSuccess extends Omit<HttpSuccess, "body"> {
  body: Uint8Array;
}
export type HttpBytesResponse = HttpBytesSuccess | HttpFailure;

/** Scan-wide FIFO limiter. A slot represents one physical fetch attempt. */
export class RequestCoordinator {
  private active = 0;
  private started = 0;
  private denied = 0;
  private readonly waiting: Array<(granted: boolean) => void> = [];

  /** Physical fetch attempts started so far (includes redirect hops and retries) */
  get startedCount(): number {
    return this.started;
  }

  /** Fetch attempts denied because the budget was exhausted */
  get deniedCount(): number {
    return this.denied;
  }

  constructor(
    readonly maxConcurrency = 8,
    // A full scan of a 404-everything site already makes ~50 physical
    // requests; the default budget must clear that floor with room for
    // redirects and retries, or ordinary scans exhaust it mid-flight.
    readonly maxRequests = 150,
  ) {}

  acquire(signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(false);
      const complete = (granted: boolean) => {
        signal?.removeEventListener("abort", abort);
        resolve(granted);
      };
      const abort = () => {
        const at = this.waiting.indexOf(complete);
        if (at >= 0) this.waiting.splice(at, 1);
        complete(false);
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.waiting.push(complete);
      this.drain();
    });
  }

  release(): void {
    this.active--;
    this.drain();
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.waiting.length > 0) {
      const next = this.waiting.shift()!;
      if (this.started >= this.maxRequests) {
        this.denied++;
        next(false);
        continue;
      }
      this.active++;
      this.started++;
      next(true);
    }
  }
}

interface ScanRequestContext {
  dnsCache: DnsCache;
  coordinator: RequestCoordinator;
  timeoutMs: number;
  deadlineMs?: number;
  registryLookup: boolean;
  signal?: AbortSignal;
  agents: Map<string, Agent>;
}
interface BridgeTransport {
  get: typeof httpGet;
  bytes: typeof httpGetBytes;
}
const bridgeTransport = new AsyncLocalStorage<BridgeTransport>();

export function runWithBridgeTransport<T>(transport: BridgeTransport, callback: () => T): T {
  return bridgeTransport.run(transport, callback);
}

const scanRequestContext = new AsyncLocalStorage<ScanRequestContext>();

/** Clamp a configured limit to a positive integer, or fall back to the default. */
function sanitizeLimit(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : fallback;
}

export function runWithScanRequestContext<T>(
  options: ScanOptions,
  callback: () => Promise<T>,
): Promise<T> {
  const agents = new Map<string, Agent>();
  const lifetime = new AbortController();
  const signal = options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal;
  return scanRequestContext.run({
    agents,
    signal,
    deadlineMs: options.deadlineMs,
    registryLookup: options.registryLookup ?? true,
    dnsCache: new Map(),
    timeoutMs: sanitizeLimit(options.timeout, DEFAULT_OPTIONS.timeout),
    coordinator: new RequestCoordinator(
      sanitizeLimit(options.maxConcurrency, 8),
      sanitizeLimit(options.maxRequests, 150),
    ),
  }, async () => {
    try {
      return await callback();
    } finally {
      lifetime.abort();
      await Promise.all(Array.from(agents.values(), agent => agent.destroy()));
    }
  });
}

/** Request stats for the current scan context, or null outside one. */
export function getScanRequestStats(): ScanRequestSummary | null {
  const context = scanRequestContext.getStore();
  if (!context) return null;
  const { timeoutMs, coordinator } = context;
  return { timeoutMs, ...(context.deadlineMs && { deadlineMs: context.deadlineMs }), registryLookup: context.registryLookup, maxConcurrency: coordinator.maxConcurrency, maxRequests: coordinator.maxRequests,
    started: coordinator.startedCount, denied: coordinator.deniedCount };
}

/** Options for httpGet (also supports POST despite the name) */
export interface HttpGetOptions {
  /** Cancel this probe while retaining the scan-wide deadline. */
  signal?: AbortSignal;
  /** HTTP method (default: "GET") */
  method?: "GET" | "HEAD" | "POST";
  /** Per-request timeout in milliseconds (default: 10000) */
  timeout?: number;
  /** Set false for a single bounded attempt. */
  retry?: boolean;
  /** Maximum number of redirects to follow (default: 5) */
  maxRedirects?: number;
  /** Maximum response body size in bytes (default: 5MB) */
  maxBodyBytes?: number;
  /** Keep up to maxBodyBytes for probes that inspect complete rejection bodies. Other probes capture at most 64 KiB. */
  captureFullErrorBody?: boolean;
  /** Scan-scoped DNS cache -- caller creates and reuses across requests */
  dnsCache?: DnsCache;
  /** Custom headers to merge with defaults */
  headers?: Record<string, string>;
  /** Request body for POST requests */
  body?: string;
  /** Internal scan-wide limiter; normally supplied through AsyncLocalStorage. */
  coordinator?: RequestCoordinator;
}

const DEFAULT_OPTIONS = {
  method: "GET" as const,
  timeout: 10_000,
  maxRedirects: 5,
  maxBodyBytes: 5 * 1024 * 1024,
};

const USER_AGENT = `milieu-cli/${getVersion()} (+https://github.com/simplyarun/milieu-cli)`;

// ---------------------------------------------------------------------------
// Error classification
// ---------------------------------------------------------------------------

function classifyFetchError(error: unknown, url: string): HttpFailure {
  if (error instanceof DOMException && error.name === "AbortError") {
    return { ok: false, error: { kind: "cancelled", message: "Request cancelled", url } };
  }
  // AbortSignal.timeout produces DOMException with name "TimeoutError"
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return { ok: false, error: { kind: "timeout", message: "Request timed out", url } };
  }

  const cause = error instanceof Error && error.cause ? error.cause : error;
  const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
  if (typeof code === "string") {
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      return { ok: false, error: { kind: "dns", message: `DNS resolution failed (${code})`, url } };
    }
    if (code === "ECONNREFUSED") return { ok: false, error: { kind: "connection_refused", message: "Connection refused", url } };
    if (/^(ETIMEDOUT|UND_ERR_(CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(code)) {
      return { ok: false, error: { kind: "timeout", message: `Request timed out (${code})`, url } };
    }
    if (/^(ECONNRESET|ECONNABORTED|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|EPIPE|UND_ERR_SOCKET)$/.test(code)) {
      return { ok: false, error: { kind: "network_error", message: `Connection failed (${code})`, url } };
    }
    if (/^(CERT_|UNABLE_TO_|ERR_TLS_|ERR_SSL_)|SELF_SIGNED_CERT|^EPROTO$/.test(code)) {
      return { ok: false, error: { kind: "ssl_error", message: `TLS error: ${code}`, url } };
    }
    return { ok: false, error: { kind: "unknown", message: `${String(error)} (${code})`, url } };
  }
  return { ok: false, error: { kind: "unknown", message: String(error), url } };
}

// ---------------------------------------------------------------------------
// Bot protection detection
// ---------------------------------------------------------------------------

function isBotProtected(status: number, headers: Record<string, string>): boolean {
  return status === 429 || headers["cf-mitigated"]?.toLowerCase() === "challenge";
}

// ---------------------------------------------------------------------------
// Convert Response headers to plain object
// ---------------------------------------------------------------------------

function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  headers.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

// ---------------------------------------------------------------------------
// Single fetch attempt (no retry)
// ---------------------------------------------------------------------------

interface FetchInternalOptions {
  method: "GET" | "HEAD" | "POST";
  timeout: number;
  maxRedirects: number;
  maxBodyBytes: number;
  captureFullErrorBody?: boolean;
  dnsCache: DnsCache;
  headers: Record<string, string>;
  body?: string;
  coordinator: RequestCoordinator;
  signal?: AbortSignal;
  retry?: boolean;
  publicProductRead?: boolean;
}

async function fetchOnce(url: string, options: FetchInternalOptions, binary?: false): Promise<HttpResponse>;
async function fetchOnce(url: string, options: FetchInternalOptions, binary: true): Promise<HttpBytesResponse>;
async function fetchOnce(url: string, options: FetchInternalOptions, binary: boolean): Promise<HttpResponse | HttpBytesResponse>;
async function fetchOnce(
  url: string,
  options: FetchInternalOptions,
  binary = false,
): Promise<HttpResponse | HttpBytesResponse> {
  let currentUrl = url;
  const redirects: string[] = [];
  let headers = options.headers;

  // Validate initial URL
  try {
    parseHttpUrl(currentUrl);
  } catch {
    return { ok: false, error: { kind: "unknown", message: "Invalid URL", url } };
  }

  for (let hop = 0; hop <= options.maxRedirects; hop++) {
    // SSRF pre-flight at every hop
    const hostname = new URL(currentUrl).hostname;
    const ssrfResult = await validateDns(hostname, options.dnsCache, {
      signal: options.signal, publicOnly: options.publicProductRead,
    });
    if (options.signal?.aborted) return classifyFetchError(options.signal.reason, currentUrl);
    if (!ssrfResult.safe) {
      return { ok: false, error: { kind: ssrfResult.reason, message: ssrfResult.error, url: currentUrl } };
    }

    const granted = await options.coordinator.acquire(options.signal);
    if (!granted) {
      if (options.signal?.aborted) return classifyFetchError(options.signal.reason, currentUrl);
      return { ok: false, error: { kind: "request_budget_exhausted", message: "Scan request budget exhausted", url: currentUrl } };
    }
    const pool = scanRequestContext.getStore()?.agents;
    const poolKey = JSON.stringify([new URL(currentUrl).origin, ssrfResult.addresses, options.timeout]);
    let dispatcher = pool?.get(poolKey);
    let response: Response | undefined;
    try {
      if (options.signal?.aborted) return classifyFetchError(options.signal.reason, currentUrl);
      if (!dispatcher) {
        dispatcher = new Agent({ connect: { lookup: pinnedLookup(ssrfResult.addresses), timeout: options.timeout, autoSelectFamily: true } });
        pool?.set(poolKey, dispatcher);
      }
      const hopTimeout = AbortSignal.timeout(options.timeout);
      const signal = options.signal ? AbortSignal.any([options.signal, hopTimeout]) : hopTimeout;
      const init: UndiciRequestInit = {
        method: options.method,
        // Manual redirects: required for SSRF re-validation at each hop and redirect chain tracking
        redirect: "manual",
        signal,
        headers,
        dispatcher,
        // POST body (only sent on first request, not on redirects)
        ...(options.method === "POST" && options.body && hop === 0
          ? { body: options.body }
          : {}),
      };
      // The fetch implementation and dispatcher must share Undici's handler contract.
      response = await undiciFetch(currentUrl, init);

      // A Journey needs only the observed status of a rejection. Never
      // follow its Location or consume its error body. Generic CDN headers
      // alone do not establish that a challenge blocked the operation.
      if (options.publicProductRead) {
        const blocked = response.status === 429 || response.headers.get("cf-mitigated")?.toLowerCase() === "challenge";
        if (blocked || response.status < 200 || response.status >= 300) {
          return { ok: false, error: { kind: blocked ? "bot_protected" : "http_error",
            message: `HTTP ${response.status}`, statusCode: response.status, url: currentUrl } };
        }
      }

      // Only follow redirect statuses, and only for GET and HEAD requests.
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (options.method === "POST" || !location || ![301, 302, 303, 307, 308].includes(response.status)) {
          return {
            ok: false,
            error: { kind: "http_error", message: `HTTP ${response.status} ${response.statusText}`, statusCode: response.status, url: currentUrl },
          };
        }
        const resolved = resolveRedirectUrl(location, currentUrl);
        // A direct-only read was answered by this redirect. Where the scan declines to follow a redirect it would
        // otherwise follow, past a chain's limit or to a target too long to request, the answer is unknown.
        const answered = options.maxRedirects === 0 && { statusCode: response.status };
        if (!resolved.ok) {
          return {
            ok: false,
            error: resolved.tooLong
              ? { kind: "http_error", message: `Redirect URL too long (max ${MAX_URL_LENGTH})`, ...answered, url: currentUrl }
              : { kind: "http_error", message: `Invalid redirect: ${resolved.error}`, statusCode: response.status, url: currentUrl },
          };
        }

        if (redirects.length >= options.maxRedirects) {
          return {
            ok: false,
            error: { kind: "http_error", message: `Too many redirects (max ${options.maxRedirects})`, ...answered, url: currentUrl },
          };
        }

        if (new URL(resolved.url).origin !== new URL(currentUrl).origin) {
          headers = Object.fromEntries(Object.entries(headers).filter(([key]) =>
            !["authorization", "proxy-authorization", "cookie", "host"].includes(key.toLowerCase()),
          ));
        }
        redirects.push(currentUrl);
        currentUrl = resolved.url;
        continue;
      }

      // Convert headers
      const headerRecord = headersToRecord(response.headers);

      const blocked = isBotProtected(response.status, headerRecord);
      if (blocked || response.status >= 400) {
        const limit = options.captureFullErrorBody ? options.maxBodyBytes : Math.min(options.maxBodyBytes, 64 * 1024);
        const captured = options.method === "HEAD" ? { body: "" } : await readBodyStream(response, limit, signal);
        return {
          ok: false,
          error: {
            kind: blocked ? "bot_protected" : "http_error",
            message: blocked ? "Bot protection detected" : `HTTP ${response.status} ${response.statusText}`,
            statusCode: response.status, url: currentUrl,
          },
          response: { status: response.status, headers: headerRecord, ...captured },
        };
      }

      // Success (2xx) -- read body
      const base = {
        ok: true as const,
        url: currentUrl,
        status: response.status,
        headers: headerRecord,
        redirects,
        durationMs: 0, // Set by outer wrapper
      };

      if (options.method === "HEAD") {
        return binary ? { ...base, body: new Uint8Array() } : { ...base, body: "" };
      }

      // Check Content-Length before reading
      const contentLength = response.headers.get("content-length");
      if (contentLength && parseInt(contentLength, 10) > options.maxBodyBytes) {
        return {
          ok: false,
          error: { kind: "body_too_large", message: `Response body exceeds ${options.maxBodyBytes} bytes`, url: currentUrl,
            statusCode: response.status },
        };
      }

      // Stream body with early cancellation at maxBodyBytes and hard timeout
      if (binary) {
        let bytes: Uint8Array | null;
        try {
          bytes = await readBodyBytes(response, options.maxBodyBytes, signal);
        } catch (error) {
          if (!options.publicProductRead) throw error;
          return {ok: false, error: { kind: signal.aborted ? "timeout" : "unknown",
            statusCode: response.status, message: "Body read interrupted", url: currentUrl }};
        }
        if (bytes === null) {
          return { ok: false, error: { kind: "body_too_large", message: `Response body exceeds ${options.maxBodyBytes} bytes`, url: currentUrl,
            statusCode: response.status } };
        }
        return { ...base, body: bytes };
      }
      return { ...base, ...await readBodyStream(response, options.maxBodyBytes, signal) };
    } catch (err) {
      return classifyFetchError(err, currentUrl);
    } finally {
      try {
        if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
        if (!pool) await dispatcher?.destroy();
      } finally {
        options.coordinator.release();
      }
    }
  }

  // Fell through without returning -- shouldn't happen, but handle gracefully
  return {
    ok: false,
    error: { kind: "http_error", message: `Too many redirects (max ${options.maxRedirects})`, url: currentUrl },
  };
}

// ---------------------------------------------------------------------------
// Retry wrapper
// ---------------------------------------------------------------------------

function isRetriable(result: HttpResponse | HttpBytesResponse): boolean {
  if (result.ok) return false;

  const { kind } = result.error;
  // Retry on timeout or connection_refused
  if (kind === "timeout" || kind === "connection_refused" || kind === "network_error") return true;

  // Retry on 5xx server errors
  if (kind === "http_error" && result.error.statusCode !== undefined && result.error.statusCode >= 500) {
    return true;
  }

  return false;
}

async function fetchWithRetry(url: string, options: FetchInternalOptions, binary?: false): Promise<HttpResponse>;
async function fetchWithRetry(url: string, options: FetchInternalOptions, binary: true): Promise<HttpBytesResponse>;
async function fetchWithRetry(
  url: string,
  options: FetchInternalOptions,
  binary = false,
): Promise<HttpResponse | HttpBytesResponse> {
  const result = await fetchOnce(url, options, binary);

  if (options.retry !== false && isRetriable(result)) {
    // Skip the retry when the budget cannot grant it — and never let a
    // denied retry mask the genuine first-attempt failure, which may drive
    // scan-abort decisions (e.g. connection_refused).
    if (options.coordinator.startedCount >= options.coordinator.maxRequests) {
      return result;
    }
    // Wait 2 seconds before retry
    if (options.signal?.aborted) return result;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, 2000);
      options.signal?.addEventListener("abort", done, { once: true });
    });
    if (options.signal?.aborted) return classifyFetchError(options.signal.reason, url);
    const retry = await fetchOnce(url, options, binary);
    if (!retry.ok && retry.error.kind === "request_budget_exhausted") {
      return result;
    }
    return retry;
  }

  return result;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Perform an HTTP request with SSRF protection, redirect tracking,
 * retry logic, and discriminated union error handling.
 *
 * Supports GET, HEAD, and POST methods. POST requests do not follow
 * redirects and require a `body` option.
 *
 * NEVER throws -- all errors are returned as HttpFailure values.
 */
export async function httpGet(
  url: string,
  options?: Partial<HttpGetOptions>,
): Promise<HttpResponse> {
  const remote = bridgeTransport.getStore();
  if (remote) return remote.get(url, options);
  const context = scanRequestContext.getStore();
  const method = options?.method ?? DEFAULT_OPTIONS.method;
  const timeout = options?.timeout ?? context?.timeoutMs ?? DEFAULT_OPTIONS.timeout;
  const maxRedirects = options?.maxRedirects ?? DEFAULT_OPTIONS.maxRedirects;
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_OPTIONS.maxBodyBytes;
  const dnsCache = options?.dnsCache ?? context?.dnsCache ?? new Map();
  const coordinator = options?.coordinator ?? context?.coordinator ?? new RequestCoordinator(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    ...(options?.headers ?? {}),
  };

  // POST requests need Content-Type if not explicitly set
  if (method === "POST" && !headers["Content-Type"] && !headers["content-type"]) {
    headers["Content-Type"] = "application/json";
  }

  const start = performance.now();

  const result = await fetchWithRetry(url, {
    method,
    timeout,
    maxRedirects,
    maxBodyBytes,
    captureFullErrorBody: options?.captureFullErrorBody,
    dnsCache,
    headers,
    body: options?.body,
    retry: options?.retry ?? method !== "POST",
    signal: options?.signal && context?.signal ? AbortSignal.any([options.signal, context.signal]) : options?.signal ?? context?.signal,
    coordinator,
  });

  const durationMs = Math.round(performance.now() - start);

  // Attach durationMs to success results
  if (result.ok) {
    return { ...result, durationMs };
  }

  return result;
}

/** Binary counterpart for internal consumers such as compressed sitemaps. */
export async function httpGetBytes(
  url: string,
  options?: Partial<HttpGetOptions> & { signal?: AbortSignal; retry?: boolean; publicProductRead?: boolean },
): Promise<HttpBytesResponse> {
  const remote = bridgeTransport.getStore();
  if (remote) return remote.bytes(url, options);
  const context = scanRequestContext.getStore();
  const timeout = options?.timeout ?? context?.timeoutMs ?? DEFAULT_OPTIONS.timeout;
  const maxRedirects = options?.maxRedirects ?? DEFAULT_OPTIONS.maxRedirects;
  const maxBodyBytes = options?.maxBodyBytes ?? DEFAULT_OPTIONS.maxBodyBytes;
  const dnsCache = options?.dnsCache ?? context?.dnsCache ?? new Map();
  const coordinator = options?.coordinator ?? context?.coordinator ?? new RequestCoordinator(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  const headers = { "User-Agent": USER_AGENT, ...(options?.headers ?? {}) };
  const start = performance.now();
  const result = await fetchWithRetry(url, {
    method: "GET", timeout, maxRedirects, maxBodyBytes, dnsCache, coordinator, headers,
    retry: options?.retry, publicProductRead: options?.publicProductRead,
    signal: options?.signal && context?.signal ? AbortSignal.any([options.signal, context.signal]) : options?.signal ?? context?.signal,
  }, true);
  if (result.ok) return { ...result, durationMs: Math.round(performance.now() - start) };
  return result;
}
