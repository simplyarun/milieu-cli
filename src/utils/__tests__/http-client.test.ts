import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock validateDns and resolveRedirectUrl
vi.mock("../ssrf.js", () => ({
  validateDns: vi.fn(),
}));

vi.mock("../url.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../url.js")>(),
  resolveRedirectUrl: vi.fn(),
}));

// The client calls undici's own fetch (Node's global fetch can't drive an
// external-undici dispatcher — see http-client.ts). Route it back to the
// stubbed global fetch so vi.stubGlobal("fetch", ...) below keeps intercepting.
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: (input: unknown, init?: unknown) =>
      (globalThis.fetch as (i: unknown, n?: unknown) => Promise<Response>)(input, init),
  };
});

import { httpGet, httpGetBytes, RequestCoordinator, runWithScanRequestContext, getScanRequestStats, pinnedLookup } from "../http-client.js";
import { getVersion } from "../../core/version.js";
import { validateDns } from "../ssrf.js";
import { resolveRedirectUrl } from "../url.js";

const mockValidateDns = vi.mocked(validateDns);
const mockResolveRedirectUrl = vi.mocked(resolveRedirectUrl);

// Helper to create a mock Response with a real ReadableStream body
function mockResponse(options: {
  status?: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
}): Response {
  const { status = 200, statusText = "OK", headers = {}, body = "" } = options;
  const h = new Headers(headers);
  const encoded = new TextEncoder().encode(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (encoded.length > 0) {
        controller.enqueue(encoded);
      }
      controller.close();
    },
  });
  return {
    status,
    statusText,
    headers: h,
    text: () => Promise.resolve(body),
    ok: status >= 200 && status < 300,
    redirected: false,
    type: "basic",
    url: "",
    clone: () => mockResponse(options),
    body: stream,
    bodyUsed: false,
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    blob: () => Promise.resolve(new Blob()),
    formData: () => Promise.resolve(new FormData()),
    json: () => Promise.resolve({}),
    bytes: () => Promise.resolve(new Uint8Array()),
  } as Response;
}

describe("SSRF connection pinning", () => {
  it("pinnedLookup resolves ANY hostname to the validated IP (defeats DNS rebinding)", () => {
    const lookup = pinnedLookup(["93.184.216.34"]);
    const cb = vi.fn();
    // A rebinding attacker would return a private IP here on the second lookup.
    lookup("rebind.evil.example", {}, cb);
    expect(cb).toHaveBeenCalledWith(null, "93.184.216.34", 4);
  });

  it("pinnedLookup reports family 6 for an IPv6 address", () => {
    const lookup = pinnedLookup(["2606:2800:220:1:248:1893:25c8:1946"]);
    const cb = vi.fn();
    lookup("example.com", {}, cb);
    expect(cb).toHaveBeenCalledWith(null, "2606:2800:220:1:248:1893:25c8:1946", 6);
  });
});

describe("RequestCoordinator", () => {
  it("defaults to 8 concurrent and 150 total requests", () => {
    const c = new RequestCoordinator();
    expect(c.maxConcurrency).toBe(8);
    // A full scan against a 404-everything site makes ~50 physical requests
    // (before redirects/retries), so the default budget must sit well above
    // that floor or every ordinary scan exhausts it mid-flight.
    expect(c.maxRequests).toBe(150);
  });

  it("counts started and denied requests", async () => {
    const c = new RequestCoordinator(2, 3);
    expect(await c.acquire()).toBe(true);
    expect(await c.acquire()).toBe(true);
    c.release();
    expect(await c.acquire()).toBe(true);
    c.release();
    expect(await c.acquire()).toBe(false);
    expect(c.startedCount).toBe(3);
    expect(c.deniedCount).toBe(1);
  });

  it("holds acquire() at max concurrency until a slot frees", async () => {
    const c = new RequestCoordinator(2, 10);
    await c.acquire();
    await c.acquire();
    let granted = false;
    const third = c.acquire().then((g) => { granted = true; return g; });
    await new Promise((r) => setImmediate(r));
    expect(granted).toBe(false);
    c.release();
    await expect(third).resolves.toBe(true);
  });
});

describe("scan request context", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    mockValidateDns.mockResolvedValue({ safe: true, addresses: ["93.184.216.34"] });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it("returns request_budget_exhausted through httpGet once the budget is spent", async () => {
    fetchSpy.mockResolvedValue(mockResponse({ status: 404, statusText: "Not Found" }));
    await runWithScanRequestContext({ maxRequests: 1 }, async () => {
      const first = await httpGet("https://example.com/a");
      expect(first.ok).toBe(false);
      const second = await httpGet("https://example.com/b");
      expect(second.ok).toBe(false);
      if (!second.ok) {
        expect(second.error.kind).toBe("request_budget_exhausted");
      }
      expect(getScanRequestStats()).toMatchObject({ started: 1, denied: 1 });
    });
  });

  it("counts retry attempts against the budget", async () => {
    // A timeout is retriable; with budget for both attempts, the retry
    // consumes a second slot — proving retries are charged.
    fetchSpy.mockRejectedValue(new DOMException("The operation timed out", "TimeoutError"));
    vi.useFakeTimers();
    await runWithScanRequestContext({ maxRequests: 2 }, async () => {
      const request = httpGet("https://example.com/a", { timeout: 50 });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("timeout");
      }
      expect(getScanRequestStats()).toMatchObject({ started: 2, denied: 0 });
    });
  });

  it("skips the retry entirely when the budget cannot grant it", async () => {
    // Budget of 1: the first attempt spends it; the retry is not started
    // and the genuine timeout (not request_budget_exhausted) is returned.
    fetchSpy.mockRejectedValue(new DOMException("The operation timed out", "TimeoutError"));
    await runWithScanRequestContext({ maxRequests: 1 }, async () => {
      const result = await httpGet("https://example.com/a", { timeout: 50 });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("timeout");
      }
      expect(getScanRequestStats()).toMatchObject({ started: 1, denied: 0 });
    });
  });

  it("returns the genuine first-attempt failure when the retry would be denied by the budget", async () => {
    // connection_refused is retriable AND drives scan-abort decisions; a
    // budget-denied retry must not mask it with request_budget_exhausted.
    const refused = new TypeError("fetch failed");
    Object.assign(refused, { cause: { code: "ECONNREFUSED" } });
    fetchSpy.mockRejectedValue(refused);

    const result = await runWithScanRequestContext({ maxRequests: 1 }, () =>
      httpGet("https://example.com/a", { timeout: 50 }),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("connection_refused");
    }
  });

  it("falls back to safe defaults when configured limits are invalid", async () => {
    fetchSpy.mockResolvedValue(mockResponse({ status: 404, statusText: "Not Found" }));

    const result = await runWithScanRequestContext(
      { maxConcurrency: Number.NaN, maxRequests: -5 },
      () => httpGet("https://example.com/a"),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.kind).toBe("http_error");
    }
  });

  it("cancels both an active request and its queued sibling without starting a second fetch", async () => {
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    fetchSpy.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      entered.resolve();
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    }));
    await runWithScanRequestContext({ maxConcurrency: 1, signal: controller.signal }, async () => {
      const first = httpGet("https://example.com/a");
      await entered.promise;
      const second = httpGet("https://example.com/b");
      controller.abort();
      const results = await Promise.all([first, second]);
      expect(results.every(result => !result.ok)).toBe(true);
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(getScanRequestStats()).toMatchObject({ started: 1, denied: 0 });
    });
  });

  it("interrupts retry backoff without sending a second request", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    fetchSpy.mockResolvedValueOnce(mockResponse({ status: 503 }));
    await runWithScanRequestContext({ signal: controller.signal }, async () => {
      const request = httpGet("https://example.com");
      await vi.advanceTimersByTimeAsync(50);
      controller.abort();
      expect((await request).ok).toBe(false);
      expect(fetchSpy).toHaveBeenCalledOnce();
    });
  });

  it("reuses the dispatcher across reads of the same validated origin", async () => {
    fetchSpy.mockImplementation(() => Promise.resolve(mockResponse({ body: "ok" })));
    await runWithScanRequestContext({}, async () => {
      await httpGet("https://example.com/a");
      await httpGet("https://example.com/b");
      expect(fetchSpy.mock.calls[0][1].dispatcher).toBe(fetchSpy.mock.calls[1][1].dispatcher);
    });
  });

  it("shares one DNS cache across all requests in a scan context", async () => {
    // Fresh Response per call — a body stream can only be read once, and 4xx
    // bodies are now read to capture the failure response.
    fetchSpy.mockImplementation(() => mockResponse({ status: 404, statusText: "Not Found" }));
    await runWithScanRequestContext({}, async () => {
      await httpGet("https://example.com/a");
      await httpGet("https://example.com/b");
    });
    const caches = mockValidateDns.mock.calls.map((call) => call[1]);
    expect(caches.length).toBeGreaterThanOrEqual(2);
    expect(caches[0]).toBe(caches[1]);
  });

  it("getScanRequestStats returns null outside a scan context", () => {
    expect(getScanRequestStats()).toBeNull();
  });
});

describe("httpGet", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    // Default: DNS is safe
    mockValidateDns.mockResolvedValue({ safe: true, addresses: ["93.184.216.34"] });
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  // -----------------------------------------------------------------------
  // Error classification tests
  // -----------------------------------------------------------------------
  describe("error classification", () => {
    it("returns kind 'timeout' on DOMException TimeoutError", async () => {
      vi.useFakeTimers();
      const err = new DOMException("The operation was aborted", "TimeoutError");
      // Both initial and retry attempt time out
      fetchSpy.mockRejectedValueOnce(err).mockRejectedValueOnce(err);

      const request = httpGet("https://example.com");
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("timeout");
      }
    }, 10_000);

    it("returns kind 'dns' on TypeError with cause.code ENOTFOUND", async () => {
      const err = new TypeError("fetch failed");
      (err as any).cause = { code: "ENOTFOUND" };
      fetchSpy.mockRejectedValueOnce(err);

      const result = await httpGet("https://nonexistent.invalid");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("dns");
      }
    });

    it("returns kind 'connection_refused' on ECONNREFUSED", async () => {
      vi.useFakeTimers();
      const err = new TypeError("fetch failed");
      (err as any).cause = { code: "ECONNREFUSED" };
      // Both initial and retry attempt fail
      fetchSpy.mockRejectedValueOnce(err).mockRejectedValueOnce(err);

      const request = httpGet("https://example.com");
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("connection_refused");
      }
    }, 10_000);

    it.each([
      ["ETIMEDOUT", "timeout"], ["UND_ERR_CONNECT_TIMEOUT", "timeout"], ["ECONNRESET", "network_error"],
      ["UNABLE_TO_GET_ISSUER_CERT", "ssl_error"], ["UNRECOGNIZED", "unknown"], ["ECONNABORTED", "network_error"],
      ["EHOSTDOWN", "network_error"], ["ENETDOWN", "network_error"], ["EADDRNOTAVAIL", "network_error"], ["EPROTO", "ssl_error"],
    ])("classifies the underlying socket error %s", async (code, kind) => {
      fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code } }));
      const result = await httpGet("https://example.com", { retry: false });
      expect(result).toMatchObject({ ok: false, error: { kind, message: expect.stringContaining(code) } });
    });

    it("does not retry POST requests by default", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 503 }));
      const result = await httpGet("https://example.com", { method: "POST", body: "{}" });
      expect(result).toMatchObject({ ok: false, error: { statusCode: 503 } });
      expect(fetchSpy).toHaveBeenCalledOnce();
    });

    it("honors a declared charset in text responses", async () => {
      fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([99, 97, 102, 233]), {
        headers: { "content-type": "text/plain; charset=iso-8859-1" },
      }));
      expect(await httpGet("https://example.com")).toMatchObject({ ok: true, body: "café" });
    });

    it("returns kind 'ssl_error' on CERT_HAS_EXPIRED", async () => {
      const err = new TypeError("fetch failed");
      (err as any).cause = { code: "CERT_HAS_EXPIRED" };
      fetchSpy.mockRejectedValueOnce(err);

      const result = await httpGet("https://expired.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("ssl_error");
      }
    });

    it("returns kind 'ssrf_blocked' when validateDns returns safe:false", async () => {
      mockValidateDns.mockResolvedValueOnce({
        safe: false,
        reason: "ssrf_blocked", error: "Hostname resolves to a restricted address",
      });

      const result = await httpGet("https://evil.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("ssrf_blocked");
      }
    });

    it("returns kind 'dns' when validateDns returns DNS resolution failure", async () => {
      mockValidateDns.mockResolvedValueOnce({
        safe: false,
        reason: "dns", error: "DNS resolution failed: ENOTFOUND",
      });

      const result = await httpGet("https://nonexistent.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("dns");
      }
    });

    it("returns kind 'unknown' for unrecognized errors", async () => {
      fetchSpy.mockRejectedValueOnce(new Error("Something weird"));

      const result = await httpGet("https://example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("unknown");
      }
    });

    it("preserves an uncoded cause from fetch", async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed", { cause: new Error("bad port") }));
      expect(await httpGet("https://example.com:6000")).toMatchObject({ ok: false,
        error: { kind: "unknown", message: "TypeError: fetch failed: bad port" } });
    });

    it.each(["file:///example.txt", "https://user:pass@example.com"])(
      "rejects unsupported URLs before DNS: %s", async (url) => {
        expect((await httpGet(url)).ok).toBe(false);
        expect(mockValidateDns).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );

    it("returns kind 'unknown' for invalid URL", async () => {
      const result = await httpGet("not a url at all");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("unknown");
        expect(result.error.message).toBe("Invalid URL");
      }
    });
  });

  // -----------------------------------------------------------------------
  // Response handling tests
  // -----------------------------------------------------------------------
  describe("response handling", () => {
    it("returns HttpSuccess with body and status 200", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 200, body: "<html>Hello</html>" }),
      );

      const result = await httpGet("https://example.com");
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.status).toBe(200);
        expect(result.body).toBe("<html>Hello</html>");
        expect(result.url).toBe("https://example.com");
        expect(result.redirects).toEqual([]);
        expect(result.durationMs).toBeGreaterThanOrEqual(0);
      }
    });

    it("returns HttpFailure kind 'http_error' with statusCode 404", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 404, statusText: "Not Found" }),
      );

      const result = await httpGet("https://example.com/missing");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("http_error");
        expect(result.error.statusCode).toBe(404);
      }
    });

    it("preserves partial body coverage on a 401 response", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 401, body: '{"error":"unauthorized"}' }));
      const result = await httpGet("https://example.com/protected", { maxBodyBytes: 8 });
      expect(result).toMatchObject({ ok: false, response: { status: 401, bodyIncomplete: true, body: '{"error"' } });
    });

    it("attaches the response (status/headers/body) to a 4xx failure", async () => {
      // A 401 is a reachable, gradeable rejection — its headers and body must
      // survive so auth-legibility / rate-limit checks can inspect them.
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 401,
          statusText: "Unauthorized",
          headers: { "www-authenticate": "Bearer", "content-type": "application/json" },
          body: '{"error":"unauthorized"}',
        }),
      );

      const result = await httpGet("https://example.com/protected");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("http_error");
        expect(result.response).toBeDefined();
        expect(result.response?.status).toBe(401);
        expect(result.response?.headers["www-authenticate"]).toBe("Bearer");
        expect(result.response?.body).toBe('{"error":"unauthorized"}');
      }
    });

    it("does NOT attach a response to a network-level failure", async () => {
      const dnsErr = new TypeError("fetch failed");
      Object.assign(dnsErr, { cause: { code: "ENOTFOUND" } });
      fetchSpy.mockRejectedValueOnce(dnsErr);

      const result = await httpGet("https://nope.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("dns");
        expect(result.response).toBeUndefined();
      }
    });

    it("returns HttpFailure kind 'http_error' with statusCode 500 after retry", async () => {
      fetchSpy
        .mockResolvedValueOnce(mockResponse({ status: 500, statusText: "Server Error" }))
        .mockResolvedValueOnce(mockResponse({ status: 500, statusText: "Server Error" }));

      vi.useFakeTimers();
      const request = httpGet("https://example.com", { timeout: 1000 });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("http_error");
        expect(result.error.statusCode).toBe(500);
      }
      // Should have been called twice (initial + 1 retry)
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  // -----------------------------------------------------------------------
  // Bot protection tests
  // -----------------------------------------------------------------------
  describe("bot protection detection", () => {
    it("returns kind 'bot_protected' for 403 with a challenge header", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 403,
          statusText: "Forbidden",
          headers: { server: "cloudflare", "cf-mitigated": "challenge" },
        }),
      );

      const result = await httpGet("https://protected.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("bot_protected");
        expect(result.error.statusCode).toBe(403);
      }
    });

    it("preserves ordinary 403 responses behind a CDN", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 403,
          statusText: "Forbidden",
          headers: { "cf-ray": "abc123" },
        }),
      );

      const result = await httpGet("https://protected.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("http_error");
      }
    });

    it("returns kind 'bot_protected' for 429", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 429, statusText: "Too Many Requests" }),
      );

      const result = await httpGet("https://ratelimited.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("bot_protected");
        expect(result.error.statusCode).toBe(429);
      }
    });

    it("returns kind 'bot_protected' for 503 with cloudflare server", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 503,
          statusText: "Service Unavailable",
          headers: { server: "cloudflare", "cf-mitigated": "challenge" },
        }),
      );

      const result = await httpGet("https://challenged.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("bot_protected");
      }
    });

    it("returns kind 'http_error' for 403 WITHOUT cloudflare indicators", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 403,
          statusText: "Forbidden",
          headers: { server: "nginx" },
        }),
      );

      const result = await httpGet("https://forbidden.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("http_error");
        expect(result.error.statusCode).toBe(403);
      }
    });
  });

  // -----------------------------------------------------------------------
  // Redirect tests
  // -----------------------------------------------------------------------
  describe("redirect handling", () => {
    it("decodes a UTF-8 Location before resolving the target", async () => {
      const origin = "https://example.com";
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: true, url: origin + "/docs/caf%C3%A9" });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 301, headers: { location: Buffer.from("/docs/café").toString("latin1") } }))
        .mockResolvedValueOnce(mockResponse({}));
      expect(await httpGet(origin)).toMatchObject({ ok: true });
      expect(mockResolveRedirectUrl).toHaveBeenCalledWith("/docs/café", origin);
    });

    it("stops a linked docs redirect before requesting an origin outside its allowlist", async () => {
      const origin = "https://example.com";
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: true, url: origin + "/docs/start/" })
        .mockReturnValueOnce({ ok: true, url: "https://other.example/guide" });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 301, headers: { location: "/docs/start/" } }))
        .mockResolvedValueOnce(mockResponse({ status: 302, headers: { location: "//other.example/guide" } }));
      expect(await httpGet(origin + "/docs/start", { redirectOrigins: [origin] })).toMatchObject({
        ok: false, error: { kind: "http_error", statusCode: 302, url: origin + "/docs/start/" },
      });
      expect(fetchSpy.mock.calls.map(call => call[0])).toEqual([origin + "/docs/start", origin + "/docs/start/"]);
    });

    it("returns redirect headers to a POST caller without following the redirect or reading its body", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 308, headers: { location: "/graphql/" }, body: "ignored" }));
      expect(await httpGet("https://example.com/graphql", { method: "POST", body: "{}" })).toMatchObject({
        ok: false, response: { status: 308, headers: { location: "/graphql/" }, body: "" },
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
    });
    it("follows redirect and returns success with redirects array", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({
        ok: true,
        url: "https://example.com/final",
      });

      fetchSpy
        .mockResolvedValueOnce(
          mockResponse({
            status: 301,
            statusText: "Moved",
            headers: { location: "/final" },
          }),
        )
        .mockResolvedValueOnce(
          mockResponse({ status: 200, body: "Final page" }),
        );

      const result = await httpGet("https://example.com", { maxRedirects: 1 });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.redirects).toEqual(["https://example.com"]);
        expect(result.url).toBe("https://example.com/final");
        expect(result.body).toBe("Final page");
      }
    });

    it("drops credentials on a cross-origin redirect", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: true, url: "https://other.example/final" });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 302, headers: { location: "//other.example/final" } }))
        .mockResolvedValueOnce(mockResponse({}));
      await httpGet("https://example.com", {
        headers: { Authorization: "test", Cookie: "test=1", Accept: "application/json" },
      });
      expect(fetchSpy.mock.calls[1][1].headers).toEqual({ "User-Agent": expect.any(String), Accept: "application/json" });
    });

    it("reports the status of a redirect without a Location header", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 302, statusText: "Found" }));
      expect(await httpGet("https://example.com")).toMatchObject({
        ok: false, error: { kind: "http_error", statusCode: 302, message: "HTTP 302 Found" },
      });
    });

    it("returns error on too many redirects", async () => {
      // Each redirect resolves successfully
      mockResolveRedirectUrl.mockReturnValue({
        ok: true,
        url: "https://example.com/loop",
      });

      // Return 301 for all hops
      fetchSpy.mockResolvedValue(
        mockResponse({
          status: 301,
          statusText: "Moved",
          headers: { location: "/loop" },
        }),
      );

      const result = await httpGet("https://example.com", { maxRedirects: 3 });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("http_error");
        expect(result.error.message).toContain("Too many redirects");
      }
    });

    it("reports the status of a redirect it was told not to follow", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: true, url: "https://example.com/" });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 302, statusText: "Found", headers: { location: "/" } }));
      expect(await httpGet("https://example.com/.well-known/api-catalog", { maxRedirects: 0 })).toMatchObject({
        ok: false, error: { kind: "http_error", statusCode: 302, message: "Too many redirects (max 0)" },
      });
    });

    it("reports no status for a followed chain that passes the redirect limit", async () => {
      mockResolveRedirectUrl.mockReturnValue({ ok: true, url: "https://example.com/loop" });
      for (let hop = 0; hop < 5; hop++) fetchSpy.mockResolvedValueOnce(mockResponse({ status: 301, headers: { location: "/loop" } }));
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 307, headers: { location: "/loop" } }));
      // A status here would let callers grade the unread end of the chain as an answer.
      expect(await httpGet("https://example.com")).toEqual({
        ok: false, error: { kind: "http_error", message: "Too many redirects (max 5)", url: "https://example.com/loop" },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(6);
    });

    it("reports no status for a redirect to a URL too long to request", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: false, error: "Redirect URL too long", tooLong: true });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 301, headers: { location: "/long" } }));
      // The target was never requested. A status here would let callers grade it as a missing resource.
      expect(await httpGet("https://example.com/openapi.json")).toEqual({
        ok: false, error: { kind: "http_error", message: "Redirect URL too long (max 8192)", url: "https://example.com/openapi.json" },
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("reports the status of a redirect to a URL too long to request when told not to follow any", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: false, error: "Redirect URL too long", tooLong: true });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 301, headers: { location: "/long" } }));
      expect(await httpGet("https://example.com/.well-known/api-catalog", { maxRedirects: 0 })).toMatchObject({
        ok: false, error: { kind: "http_error", statusCode: 301, message: "Redirect URL too long (max 8192)" },
      });
    });

    it("reports the status of a redirect whose target is not a URL", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({ ok: false, error: "Invalid redirect URL" });
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 301, headers: { location: "https://" } }));
      expect(await httpGet("https://example.com/openapi.json")).toMatchObject({
        ok: false, error: { kind: "http_error", statusCode: 301, message: "Invalid redirect: Invalid redirect URL" },
      });
    });

    it("returns ssrf_blocked when redirect target resolves to private IP", async () => {
      mockResolveRedirectUrl.mockReturnValueOnce({
        ok: true,
        url: "https://internal.example.com/secret",
      });

      // First hop is safe, second (redirect target) is blocked
      mockValidateDns
        .mockResolvedValueOnce({ safe: true, addresses: ["93.184.216.34"] })
        .mockResolvedValueOnce({
          safe: false,
          reason: "ssrf_blocked", error: "Hostname resolves to a restricted address",
        });

      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 302,
          statusText: "Found",
          headers: { location: "https://internal.example.com/secret" },
        }),
      );

      const result = await httpGet("https://example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("ssrf_blocked");
      }
    });
  });

  // -----------------------------------------------------------------------
  // Retry tests
  // -----------------------------------------------------------------------
  describe("retry logic", () => {
    it("can limit a text GET to one attempt", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 500, statusText: "Server Error" }));
      const result = await httpGet("https://example.com", { retry: false });
      expect(result).toMatchObject({ ok: false, error: { statusCode: 500 } });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("retries once on 500 and returns success on second attempt", async () => {
      vi.useFakeTimers();
      fetchSpy
        .mockResolvedValueOnce(mockResponse({ status: 500, statusText: "Server Error" }))
        .mockResolvedValueOnce(mockResponse({ status: 200, body: "Recovered" }));

      const request = httpGet("https://example.com");
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.body).toBe("Recovered");
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    }, 10_000);

    it("retries once on timeout and returns success on second attempt", async () => {
      vi.useFakeTimers();
      const timeoutErr = new DOMException("The operation was aborted", "TimeoutError");
      fetchSpy
        .mockRejectedValueOnce(timeoutErr)
        .mockResolvedValueOnce(mockResponse({ status: 200, body: "Recovered" }));

      const request = httpGet("https://example.com");
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.body).toBe("Recovered");
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    }, 10_000);

    it.each(["ECONNABORTED", "EHOSTDOWN", "ENETDOWN", "EADDRNOTAVAIL"])("retries once after the network error %s", async code => {
      vi.useFakeTimers();
      fetchSpy
        .mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code } }))
        .mockResolvedValueOnce(mockResponse({ status: 200, body: "Recovered" }));

      const request = httpGet("https://example.com");
      await vi.advanceTimersByTimeAsync(2000);
      expect(await request).toMatchObject({ ok: true, body: "Recovered" });
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("gives a binary retry a fresh hop signal while respecting the caller signal", async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      fetchSpy.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"))
        .mockResolvedValueOnce(mockResponse({ body: "ok" }));
      const request = httpGetBytes("https://example.com", { signal: controller.signal });
      await vi.advanceTimersByTimeAsync(2000);
      const result = await request;
      expect(result.ok && new TextDecoder().decode(result.body)).toBe("ok");
      expect(fetchSpy.mock.calls[0][1].signal).not.toBe(fetchSpy.mock.calls[1][1].signal);
    });

    it("does NOT retry on 404", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 404, statusText: "Not Found" }),
      );

      const result = await httpGet("https://example.com/missing");
      expect(result.ok).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("does NOT retry on dns failure", async () => {
      mockValidateDns.mockResolvedValueOnce({
        safe: false,
        reason: "dns", error: "DNS resolution failed: ENOTFOUND",
      });

      const result = await httpGet("https://nonexistent.invalid");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("dns");
      }
      // fetch should not even be called -- DNS failed in pre-flight
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    });

    it("does NOT retry on ssrf_blocked", async () => {
      mockValidateDns.mockResolvedValueOnce({
        safe: false,
        reason: "ssrf_blocked", error: "Hostname resolves to a restricted address",
      });

      const result = await httpGet("https://evil.example.com");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.kind).toBe("ssrf_blocked");
      }
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    });
  });

  // -----------------------------------------------------------------------
  // HEAD method test
  // -----------------------------------------------------------------------
  describe("HEAD method", () => {
    it("returns empty body for HEAD requests", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 200, body: "Should not appear" }),
      );

      const result = await httpGet("https://example.com", { method: "HEAD" });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.body).toBe("");
      }
    });
  });

  // -----------------------------------------------------------------------
  // User-Agent test
  // -----------------------------------------------------------------------
  describe("User-Agent header", () => {
    it("sends a User-Agent derived from the package version", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 200, body: "OK" }),
      );

      await httpGet("https://example.com");

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const callArgs = fetchSpy.mock.calls[0];
      const requestOptions = callArgs[1];
      expect(requestOptions.headers["User-Agent"]).toBe(`milieu-cli/${getVersion()} (+https://github.com/simplyarun/milieu-cli)`);
      // Never ship the stale hardcoded 0.1.0 again.
      expect(requestOptions.headers["User-Agent"]).not.toBe("milieu-cli/0.1.0");
    });

    it("passes a connection-pinning dispatcher to fetch (SSRF hardening)", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ status: 200, body: "OK" }));

      await httpGet("https://example.com");

      const init = fetchSpy.mock.calls[0][1] as { dispatcher?: unknown };
      expect(init.dispatcher).toBeDefined();
    });
  });

  // -----------------------------------------------------------------------
  // Body size limit test
  // -----------------------------------------------------------------------
  describe("body size limits", () => {
    it("uses a Unicode byte-order mark over a conflicting charset", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ headers: { "content-type": "text/plain; charset=windows-1252" }, body: "\ufeffguide ✓" }));
      expect(await httpGet("https://example.com")).toMatchObject({ ok: true, body: "guide ✓" });
    });

    it("returns body_too_large when Content-Length exceeds maxBodyBytes", async () => {
      fetchSpy.mockResolvedValueOnce(
        mockResponse({
          status: 200,
          headers: { "content-length": "10000000", "content-type": "application/pdf" },
        }),
      );

      const result = await httpGet("https://example.com", { maxBodyBytes: 5 * 1024 * 1024 });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatchObject({ kind: "body_too_large", contentType: "application/pdf" });
        expect(result.response).toBeUndefined();
      }
    });

    it("stops reading body stream at maxBodyBytes without downloading the rest", async () => {
      const largeBody = "x".repeat(200);
      fetchSpy.mockResolvedValueOnce(
        mockResponse({ status: 200, body: largeBody }),
      );

      const result = await httpGet("https://example.com", { maxBodyBytes: 100 });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.body.length).toBe(100);
        expect(result.bodyIncomplete).toBe(true);
      }
    });

    it("rejects an interrupted binary response", async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) { controller.error(new Error("Body read failed")); },
      });
      fetchSpy.mockResolvedValueOnce(new Response(stream));
      expect(await httpGetBytes("https://example.com/spec.gz")).toMatchObject({
        ok: false, error: { kind: "unknown" },
      });
    });

    it("rejects a binary response over the streaming limit", async () => {
      fetchSpy.mockResolvedValueOnce(mockResponse({ body: "binary" }));
      expect(await httpGetBytes("https://example.com/spec.gz", { maxBodyBytes: 5 }))
        .toMatchObject({ ok: false, error: { kind: "body_too_large" } });
    });

    it("reads body correctly when delivered in multiple chunks", async () => {
      const h = new Headers();
      const chunkA = new TextEncoder().encode("Hello ");
      const chunkB = new TextEncoder().encode("World!");
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunkA);
          controller.enqueue(chunkB);
          controller.close();
        },
      });
      const response = {
        status: 200,
        statusText: "OK",
        headers: h,
        text: () => Promise.resolve("Hello World!"),
        body: stream,
        bodyUsed: false,
        ok: true,
        redirected: false,
        type: "basic",
        url: "",
        clone: () => response,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        formData: () => Promise.resolve(new FormData()),
        json: () => Promise.resolve({}),
        bytes: () => Promise.resolve(new Uint8Array()),
      } as Response;

      fetchSpy.mockResolvedValueOnce(response);

      const result = await httpGet("https://example.com");
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.body).toBe("Hello World!");
      }
    });

    it("stops mid-chunk when maxBodyBytes falls within a chunk boundary", async () => {
      const h = new Headers();
      const chunk1 = new TextEncoder().encode("aaaa"); // 4 bytes
      const chunk2 = new TextEncoder().encode("bbbbbbbb"); // 8 bytes
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(chunk1);
          controller.enqueue(chunk2);
          controller.close();
        },
      });
      const response = {
        status: 200,
        statusText: "OK",
        headers: h,
        text: () => Promise.resolve("aaaabbbbbbbb"),
        body: stream,
        bodyUsed: false,
        ok: true,
        redirected: false,
        type: "basic",
        url: "",
        clone: () => response,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        formData: () => Promise.resolve(new FormData()),
        json: () => Promise.resolve({}),
        bytes: () => Promise.resolve(new Uint8Array()),
      } as Response;

      fetchSpy.mockResolvedValueOnce(response);

      const result = await httpGet("https://example.com", { maxBodyBytes: 7 });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.body).toBe("aaaabbb"); // 4 from chunk1 + 3 from chunk2
        expect(result.body.length).toBe(7);
      }
    });

    it("returns partial data when body read times out", async () => {
      const h = new Headers();
      // Simulate a slow stream: first chunk arrives immediately, second never comes
      let resolveSecondRead: (() => void) | undefined;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("fast-data"));
          // Don't close — simulate a stalled stream
        },
        cancel() {
          // Stream was cancelled (by our timeout) — resolve any pending read
          if (resolveSecondRead) resolveSecondRead();
        },
      });
      const response = {
        status: 200,
        statusText: "OK",
        headers: h,
        text: () => Promise.resolve(""),
        body: stream,
        bodyUsed: false,
        ok: true,
        redirected: false,
        type: "basic",
        url: "",
        clone: () => response,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
        blob: () => Promise.resolve(new Blob()),
        formData: () => Promise.resolve(new FormData()),
        json: () => Promise.resolve({}),
        bytes: () => Promise.resolve(new Uint8Array()),
      } as Response;

      fetchSpy.mockResolvedValueOnce(response);

      const result = await httpGet("https://example.com", { timeout: 200 });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.bodyIncomplete).toBe(true);
        // Should get the first chunk that arrived before timeout
        expect(result.body).toBe("fast-data");
      }
    }, 5000);
  });

  // -----------------------------------------------------------------------
  // Never throws test
  // -----------------------------------------------------------------------
  describe("never throws", () => {
    it("catches all errors and returns HttpFailure", async () => {
      fetchSpy.mockRejectedValueOnce(null);

      const result = await httpGet("https://example.com");
      expect(result.ok).toBe(false);
      // Should not throw -- should return a result
    });
  });
});
