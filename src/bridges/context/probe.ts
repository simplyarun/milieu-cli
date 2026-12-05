import { effectiveOrigin, MAX_URL_LENGTH, parseReference } from "../../utils/url.js";
import { mediaType } from "../../utils/http-types.js";
import { httpGet } from "../../utils/http-client.js";
import { OVERSIZED, readJson } from "../standards/probe-evidence.js";
import type { HttpResponse, ScanContext } from "../../core/types.js";
import { collectOperations, openApiServerUrl, swaggerBasePath, type ParsedOpenApiSpec } from "../schema/oas-types.js";
import { operationParameters, resolvePathItem, resolveRequestBody, SchemaWorkBudget, SchemaWorkLimit } from "../schema/schema-sources.js";

/**
 * The bridge holds the parsed OpenAPI document, which can be most of its heap, while it reads the answers to its
 * own requests. So it parses a JSON body of at most this many characters, about 10 MB parsed.
 */
export const CONTEXT_JSON_SIZE = 262_144;

export interface Probe {
  probeUrl: string;
  method: "GET";
  probeSource: "operation" | "protected_operation" | "fallback";
}

/** OpenAPI resolves server URLs against the document which defined them. */
function serverBase(spec: ParsedOpenApiSpec, servers: unknown, origin: string, documentUrl: string | undefined, budget: SchemaWorkBudget): string | null {
  const document = documentUrl ? URL.parse(documentUrl) : null;
  if (spec.swagger === "2.0") {
    if (spec.host === undefined && document && document.origin !== origin) return null;
    return swaggerBasePath(spec, origin);
  }
  if (servers !== undefined && !Array.isArray(servers)) return null;
  for (const server of servers?.length ? servers : [{ url: "/" }]) {
    budget.charge();
    const raw = openApiServerUrl(server);
    if (!raw || /[?#\\\s]/.test(raw) || (!document && !/^(?:\/|https?:\/\/)/i.test(raw))) continue;
    const url = parseReference(raw, document?.href ?? origin);
    if (url?.origin === origin && !url.username && !url.password) return url.pathname.replace(/\/$/, "");
  }
  return null;
}

/** Prefer explicit operation security to inherited security for an auth sample. */
export function selectProbe(ctx: ScanContext, purpose: "rate" | "auth", budget = new SchemaWorkBudget()): Probe {
  const spec = ctx.shared.openApiSpec;
  const documentUrl = ctx.shared.openApiCheck?.data?.documentUrl;
  const site = effectiveOrigin(ctx.baseUrl, ctx.shared.pageUrl);
  const fallback: Probe = { method: "GET", probeSource: "fallback", probeUrl: site + "/api" };
  if (!spec) return fallback;
  const document = typeof documentUrl === "string" ? documentUrl : undefined;
  // The canonical origin widens the probe scope only when the contract itself was served there.
  const origins = site !== ctx.baseUrl && document && URL.parse(document)?.origin === site ? [site, ctx.baseUrl] : [ctx.baseUrl];
  // A server on the canonical origin is preferred; one that names the scan origin is still in scope.
  const locate = (servers: unknown) => {
    for (const origin of origins) {
      const base = serverBase(spec, servers, origin, document, budget);
      if (base !== null) return { origin, base };
    }
    return null;
  };
  const isProtected = (security: unknown): boolean => Array.isArray(security) && security.length > 0 &&
    security.every(s => {
      budget.charge();
      return s && typeof s === "object" && !Array.isArray(s) && Object.keys(s).length > 0;
    });
  let defaultServer: ReturnType<typeof locate> | undefined;
  let defaultProtection: boolean | undefined;
  let inherited: Probe | undefined;
  for (const [path, method, op] of collectOperations(spec, budget)) {
    if (method !== "get" || /[{}?#\s]/.test(path)) continue;
    const item = resolvePathItem(spec, path, budget);
    if (!item) continue;
    for (const group of [item.parameters, op.parameters]) if (Array.isArray(group)) budget.charge(group.length);
    if ([item.parameters, op.parameters].some(value => value !== undefined &&
        (!Array.isArray(value) || value.some(p => !p || typeof p !== "object" || Array.isArray(p))))) continue;
    if (operationParameters(spec, path, op, budget).some(p => !p.name || !p.in || p.required || p.$ref || p.in === "path")) continue;
    if (op.requestBody && spec.swagger !== "2.0") {
      const body = resolveRequestBody(spec, op, budget);
      if (!body || body.required) continue;
    }
    const servers = op.servers !== undefined ? op.servers : item.servers;
    let server: ReturnType<typeof locate>;
    if (servers === undefined || spec.swagger === "2.0") {
      if (defaultServer === undefined) defaultServer = locate(spec.servers);
      server = defaultServer;
    } else {
      server = locate(servers);
    }
    if (server === null) continue;
    const { origin, base } = server;
    const url = new URL(origin + base + path);
    if (url.origin !== origin || url.pathname !== base + path) continue;
    // Another operation or the fallback can still be measured; a longer URL is one the scanner never requests.
    if (url.href.length > MAX_URL_LENGTH) continue;
    const protectedGet = op.security === undefined
      ? (defaultProtection ??= isProtected(spec.security)) : isProtected(op.security);
    if (purpose === "rate") {
      const candidate: Probe = { method: "GET", probeSource: "operation", probeUrl: url.href };
      if (!protectedGet) return candidate;
      inherited ??= candidate;
      continue;
    }
    if (!protectedGet) continue;
    const candidate: Probe = { method: "GET", probeSource: "protected_operation", probeUrl: url.href };
    if (op.security !== undefined) return candidate;
    inherited ??= candidate;
  }
  return inherited ?? fallback;
}

export type ProbeCache = Map<string, Promise<HttpResponse>>;

export async function readProbe(ctx: ScanContext, purpose: "auth" | "rate", cache?: ProbeCache) {
  let selected: Probe;
  try { selected = selectProbe(ctx, purpose); } catch (error) {
    if (error instanceof SchemaWorkLimit) return null;
    throw error;
  }
  const timeout = Math.min(ctx.options.timeout ?? 10_000, 5000);
  const result = cache?.get(selected.probeUrl) ?? httpGet(selected.probeUrl, { timeout, captureFullErrorBody: true });
  cache?.set(selected.probeUrl, result);
  return { selected, result: await result, timeout };
}

export function observeProbe(probe: Probe, result: HttpResponse) {
  const httpStatus = result.ok ? result.status : result.response?.status ?? result.error.statusCode ?? null;
  const final = httpStatus !== null ? URL.parse(result.ok ? result.url : result.error.url) : null;
  const responseUrl = final && ["http:", "https:"].includes(final.protocol) ? final.origin + final.pathname : undefined;
  const hasQuery = final?.href.split("#", 1)[0].includes("?") === true;
  const data = { ...probe, httpStatus, ...(responseUrl && { responseUrl }), ...(hasQuery && { responseHasQuery: true }) };
  const response = result.ok ? result : result.response;
  const incomplete = response && (httpStatus === 206 || response.headers["content-range"] !== undefined ||
    ("bodyIncomplete" in response && response.bodyIncomplete === true));
  const contentType = mediaType(response?.headers);
  const sample = response?.body.trimStart().slice(0, 512) ?? "";
  const html = contentType === "text/html" || contentType === "application/xhtml+xml" || /^<(?:!doctype\s+html|html|head|body)\b/i.test(sample);
  let json = false;
  if (probe.probeSource === "fallback" && response && !html && /^[{\[]/.test(sample) &&
      (!contentType || contentType === "application/json" || contentType.endsWith("+json"))) {
    try { json = readJson(response.body, CONTEXT_JSON_SIZE) !== OVERSIZED; } catch { /* A truncated or invalid body cannot establish an API fallback, nor can one too large to parse. */ }
  }
  const authChallenge = (httpStatus === 401 || httpStatus === 403) && Boolean(response?.headers["www-authenticate"]);
  const sameResource = responseUrl === probe.probeUrl && !hasQuery && !final?.username && !final?.password;
  const attributable = sameResource && !incomplete && httpStatus !== null && (httpStatus < 300 || httpStatus >= 400) &&
    (probe.probeSource !== "fallback" || (!html && (json || authChallenge)));
  return { data, response, html, attributable };
}
