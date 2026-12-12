import { parseReference, sameSiteOrigin } from "../../utils/url.js";
import { isHtmlMediaType, mediaType } from "../../utils/http-types.js";
import { OVERSIZED, readJson } from "../../utils/bounded-json.js";
import { readOpenApiDocument, REFUSAL_MESSAGES, type SpecRefusal } from "./openapi-document.js";
import { authDenied, missingControl, unmeasured } from "../evidence.js";
import { isRecord } from "../../utils/record.js";
import type { Check, HttpResponse, HttpSuccess } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";
import { collectOperations, type ParsedOpenApiSpec } from "../schema/oas-types.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OpenApiResult {
  check: Check;
  detected: boolean;
  /** OpenAPI 3.1+ top-level `webhooks` key found */
  hasWebhooks: boolean;
  /** OpenAPI 3.0+ `callbacks` found in any operation */
  hasCallbacks: boolean;
  /** The spec as JSON text when a JSON or YAML spec was read. The bridges that read it parse it: parsed, it costs each of them several times the text. */
  specText: string | null;
  /** Query-free URLs actually visited on the way to the parsed document. */
  verifiedDocumentUrls?: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Spec paths -- expect raw JSON/YAML */
const SPEC_PATHS = [
  "/openapi.json",
  "/swagger.json",
  "/api-docs",
  "/v3/api-docs",
  "/v2/api-docs",
  "/swagger/v1/swagger.json",
  "/api/openapi.json",
  "/api/swagger.json",
  "/.well-known/openapi.json",
  "/openapi.yaml",
  "/api/v1/openapi.json",
  "/api/v1/swagger.json",
  "/v3/api-docs.yaml",
  "/v2/swagger.json",
  "/api/v2/openapi.json",
  "/api/v3/openapi.json",
  "/spec.json",
] as const;

/** Doc UI paths -- expect HTML with embedded spec URL */
const DOC_UI_PATHS = [
  "/swagger-ui.html",
  "/swagger-ui/",
  "/docs",
  "/redoc",
  "/api/docs",
  "/documentation",
  "/",
] as const;

/** All paths combined */
const ALL_PATHS = [...SPEC_PATHS, ...DOC_UI_PATHS];

const YAML_TYPES = new Set([
  "application/yaml",
  "text/yaml",
  "application/x-yaml",
  "application/vnd.oai.openapi",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function readAsYaml(response: HttpSuccess, path: string): boolean {
  const ct = mediaType(response.headers);
  return YAML_TYPES.has(ct) || ct.endsWith("+yaml") || /\.ya?ml$/i.test(path);
}

function detectSpec(response: HttpSuccess, path: string): OpenApiResult | SpecRefusal | null {
  if (unmeasured(response) || isHtmlMediaType(mediaType(response.headers))) return null;
  const yaml = readAsYaml(response, path);
  const read = readOpenApiDocument(response.body, yaml);
  if (read === null || typeof read === "symbol") return read;
  const { spec, specType, version } = read;


  const document = new URL(response.url);
  const chain = [...response.redirects, response.url].map(raw => new URL(raw));
  const safeIdentity = (u: URL) => ["https:", "http:"].includes(u.protocol) && !u.username && !u.password && !u.search;
  const verifiedDocumentUrls = (chain.every(safeIdentity) ? chain : [document].filter(safeIdentity))
    .map(u => u.origin + u.pathname);
  const paths = spec.paths ?? {};
  const endpointCount = Object.keys(paths).filter(path => path.startsWith("/")).length;
  const hasWebhooks = isRecord(spec.webhooks) && Object.keys(spec.webhooks).length > 0;
  const hasCallbacks = specType === "openapi" && collectOperations(spec as ParsedOpenApiSpec).some(([, , op]) =>
    "callbacks" in op && isRecord(op.callbacks) && Object.keys(op.callbacks).length > 0);

  return {
    check: {
      id: "openapi_spec", label: "OpenAPI Spec", status: "pass",
      detail: `OpenAPI ${version} found with ${endpointCount} endpoints`,
      data: {
        version, specType, endpointCount, path,
        documentUrl: document.origin + document.pathname,
        ...(document.search ? { documentHasQuery: true } : {}),
      },
    },
    detected: true, hasWebhooks, hasCallbacks, specText: read.text, verifiedDocumentUrls,
  };
}

/**
 * Patterns that extract spec URLs from HTML or JS content. A pattern whose scan can fail far from its
 * start ends with a capture-free alternative that consumes the scanned span: every later start inside
 * that span would fail the same way, and rescanning it from each start is quadratic in the body size.
 */
const SPEC_URL_PATTERNS = [
  // 1. Swagger UI initializer: SwaggerUIBundle({ url: "/openapi.json" })
  /SwaggerUI(?:Bundle|Standalone)?\s*\(\s*\{(?:[^}]*url\s*:\s*["']([^"']+)["']|[^}]*)/g,
  // 2. Swagger UI configUrl: SwaggerUIBundle({ configUrl: "/swagger-config" })
  /SwaggerUI(?:Bundle|Standalone)?\s*\(\s*\{(?:[^}]*configUrl\s*:\s*["']([^"']+)["']|[^}]*)/g,
  // 3. Swagger UI swaggerUrl (older): swaggerUrl: "/api/swagger.json"
  /swaggerUrl\s*:\s*["']([^"']+)["']/g,
  // 4. ReDoc spec-url attribute: <redoc spec-url="/api/openapi.json">
  /(?:spec-url|data-spec-url)\s*=\s*["']([^"']+)["']/g,
  // 5. Generic spec path (relative): "/some-path/openapi.json"
  /["'](\/[^"']*(?:openapi|swagger)\.(?:json|ya?ml))["']/g,
  // 6. Generic spec URL (absolute): "https://host/path/openapi.json"
  /["'](https?:\/\/[^"']*(?:openapi|swagger)\.(?:json|ya?ml))["']/g,
  // 7. fetch() call to JSON/YAML (Flasgger pattern): fetch("/spec.json")
  /fetch\(\s*["']([^"']+\.(?:json|ya?ml))["']\s*\)/g,
  // 8. Unquoted spec URLs in JS (template literals, config strings)
  /(https?:\/\/[^\s,`"'<>]+(?:openapi|swagger)\.(?:json|ya?ml))|https?:\/\/[^\s,`"'<>]*/g,
];

// The quoted value runs to the next quote, so testing it for "swagger" once avoids nested backtracking.
const SCRIPT_URL_PATTERNS = [/<script[^<>]+src=["']((?=[^"']*swagger)[^"']*\.js)["']/gi];
const MAX_CANDIDATES = 3;

/** Whether the URL is the counterpart origin's copy of a URL the scan origin was already probed at. */
function repeatsProbe(url: URL, base: URL, probed: Set<string>): boolean {
  return probed.has(base.origin + url.href.slice(url.origin.length));
}

/** Keep only same-site candidates that might actually be fetched. */
function collectCandidates(
  body: string, pageUrl: string, base: URL, patterns: RegExp[], candidates: Set<string>, excluded?: Set<string>, repeats?: Set<string>,
): void {
  if (candidates.size >= MAX_CANDIDATES) return;
  for (const pattern of patterns) {
    for (const match of body.matchAll(pattern)) {
      if (match[1] === undefined) continue;
      const url = parseReference(match[1], pageUrl);
      if (!url || !sameSiteOrigin(url, base) || url.username || url.password) continue;
      url.hash = "";
      if (excluded?.has(url.href)) continue;
      (repeats && excluded && repeatsProbe(url, base, excluded) ? repeats : candidates).add(url.href);
      if (candidates.size >= MAX_CANDIDATES) return;
    }
  }
}

/** Read only machine-description targets from an RFC 9727 JSON Linkset. OVERSIZED for a catalog too large to parse. */
function catalogCandidates(response: HttpSuccess, excluded: Set<string>): string[] | typeof OVERSIZED {
  if (mediaType(response.headers) !== "application/linkset+json") return [];
  let catalog: unknown;
  try {
    catalog = readJson(response.body);
  } catch {
    return [];
  }
  if (catalog === OVERSIZED) return catalog;
  if (!isRecord(catalog) || !Array.isArray(catalog.linkset)) return [];

  const catalogUrl = new URL(response.url);
  const candidates = new Set<string>();
  for (const context of catalog.linkset) {
    if (!isRecord(context) || !Array.isArray(context["service-desc"])) continue;
    for (const link of context["service-desc"]) {
      if (!isRecord(link) || typeof link.href !== "string" || !link.href.trim()) continue;
      if (link.type !== undefined) {
        if (typeof link.type !== "string") continue;
        const type = link.type.split(";")[0].trim().toLowerCase();
        if (type !== "application/json" && !YAML_TYPES.has(type) && !/\+(json|yaml)$/.test(type)) continue;
      }
      const url = parseReference(link.href, response.url);
      if (!url || url.protocol !== catalogUrl.protocol || url.origin !== catalogUrl.origin || url.username || url.password) continue;
      url.hash = "";
      if (excluded.has(url.href)) continue;
      candidates.add(url.href);
      if (candidates.size >= MAX_CANDIDATES) return [...candidates];
    }
  }
  return [...candidates];
}

async function probeSpecCandidates(
  get: typeof httpGet, detect: (response: HttpSuccess, path: string) => OpenApiResult | null,
  urls: string[], timeout?: number, catalogUrl?: string,
) {
  // Each candidate is read as it arrives and its body let go: the first in the list that is a spec still wins,
  // and the others are not held beside the one being parsed.
  let hit: { index: number; spec: OpenApiResult } | undefined;
  await Promise.all(urls.map(async (url, index) => {
    const response = await get(url, {
      timeout,
      ...(catalogUrl ? { maxRedirects: 0 } : {}),
      headers: { Accept: "application/json, application/yaml, */*" },
    });
    if (!response.ok || (hit && hit.index < index)) return;
    const spec = detect(response, new URL(url).pathname);
    if (spec) hit = { index, spec };
  }));
  if (!hit) return null;
  const { index, spec } = hit;
  if (catalogUrl) {
    const catalog = new URL(catalogUrl);
    const published = new URL(urls[index]);
    const target = published.origin + published.pathname;
    const safe = !catalog.search && !catalog.username && !catalog.password &&
      !published.search && !published.username && !published.password && spec.verifiedDocumentUrls?.includes(target);
    spec.check.data = { ...spec.check.data, source: "api-catalog",
      ...(safe ? { catalogRoute: { source: catalog.origin + catalog.pathname, target } } : {}) };
  }
  return spec;
}

// APIs.guru Registry Lookup
// ---------------------------------------------------------------------------

/**
 * Look up the domain in the APIs.guru public registry.
 *
 * Uses the lightweight provider endpoint (~550 bytes compressed).
 * Returns the first advertised HTTP(S) spec URL, null for a miss, or undefined if the registry could not be read.
 *
 * This catches companies like Stripe that publish their OpenAPI spec on GitHub
 * rather than self-hosting it at a standard path on their own domain.
 */
async function lookupApisGuru(
  get: typeof httpGet,
  domain: string,
  timeout?: number,
): Promise<string | null | undefined> {
  const result = await get(`https://api.apis.guru/v2/${domain}.json`, {
    timeout, retry: false, maxRedirects: 0,
    headers: { Accept: "application/json" },
  });
  if (!result.ok) return missingControl(result) ? null : undefined;
  if (unmeasured(result)) return undefined;

  try {
    const parsed: unknown = readJson(result.body);
    if (!isRecord(parsed) || !isRecord(parsed.apis)) return undefined;
    const entries = Object.values(parsed.apis);
    if (!entries.length) return null;
    for (const api of entries) {
      if (!isRecord(api)) continue;
      for (const value of [api.swaggerUrl, api.swaggerYamlUrl]) {
        if (typeof value !== "string") continue;
        const url = parseReference(value);
        if (url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password) return url.href;
      }
    }
  } catch { /* An unreadable registry response cannot establish absence. */ }
  return undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Inspect common spec and UI paths, same-site UI/sitemap candidates, and the API catalog.
 * Check path-specific authentication before consulting the optional external registry.
 *
 * Optionally accepts sitemap-discovered API URLs as additional candidates
 * to probe in Phase 3b (secondary validation).
 *
 * Returns a Check with id "openapi_spec" and a boolean indicating whether
 * any valid spec was detected (for ctx.shared.openApiDetected).
 */
async function discoverSelfHosted(
  baseUrl: string,
  timeout?: number,
  sitemapCandidateUrls: string[] = [],
  homepage?: HttpSuccess,
): Promise<OpenApiResult> {
  const id = "openapi_spec";
  const label = "OpenAPI Spec";

  // Every discovery wave contributes to coverage. A timeout, blocked fetch,
  // server failure or truncated body cannot establish a missing contract.
  let budgetDenied = false;
  let unavailable = false;
  const get: typeof httpGet = async (url, options) => {
    const response = await httpGet(url, options);
    if (!response.ok && response.error.kind === "request_budget_exhausted") budgetDenied = true;
    else unavailable ||= unmeasured(response);
    return response;
  };
  // A readable spec elsewhere still wins over a candidate too large to inspect.
  let refusal: string | undefined;
  const detect = (response: HttpSuccess, path: string) => {
    const result = detectSpec(response, path);
    if (typeof result !== "symbol") return result;
    refusal ??= REFUSAL_MESSAGES[result];
    return null;
  };

  const rootUrl = new URL("/", baseUrl).href;
  const reusableHomepage = homepage && homepage.status === 200 && !unmeasured(homepage) &&
    !homepage.redirects.length && URL.parse(homepage.url)?.href === rootUrl && isHtmlMediaType(mediaType(homepage.headers));

  const base = new URL(baseUrl);
  const standardUrls = new Set(ALL_PATHS.map((p) => new URL(p, baseUrl).href));
  const allProbedUrls = new Set(standardUrls);
  // A standard path redirected to the same path on another origin is that origin's standard path, already probed.
  // Any other redirect target stays a candidate: its body was not necessarily read as a spec.
  const recordLanding = (response: HttpResponse, path: string) => {
    const landed = URL.parse(response.ok ? response.url : response.error.url);
    if (landed && landed.href === URL.parse(path, landed.origin)?.href) allProbedUrls.add(landed.href);
  };
  // Landings are not all known while pages settle. A landing is a standard path, so it can only be sorted as a repeat.
  const pageCandidates = (response: HttpSuccess) => {
    const spec = new Set<string>();
    const repeats = new Set<string>();
    const scripts = new Set<string>();
    // Relative references resolve against the document after redirects; candidates stay on the scanned site.
    collectCandidates(response.body, response.url, base, SPEC_URL_PATTERNS, spec, standardUrls, repeats);
    if (!spec.size) collectCandidates(response.body, response.url, base, SCRIPT_URL_PATTERNS, scripts);
    return { spec, repeats, scripts };
  };

  // Fetch the candidate paths concurrently, reusing a complete HTML homepage when available. Each response is
  // reduced as it settles: on a catch-all site every probe returns the same page, and holding them all can exhaust the heap.
  // Phase 2: the lowest-index spec-path hit wins, so a path after an earlier hit need not be parsed.
  let specHit: { index: number; result: OpenApiResult } | undefined;
  const [specPathDenied, docUiCandidates] = await Promise.all([
    Promise.all(SPEC_PATHS.map(async (path, index) => {
      const response = await get(new URL(path, baseUrl).href, {
        timeout,
        headers: { Accept: "application/json, application/yaml, */*" },
      });
      recordLanding(response, path);
      if (response.ok && (!specHit || index < specHit.index)) {
        const result = detect(response, path);
        if (result) specHit = { index, result };
      }
      return authDenied(response);
    })),
    Promise.all(DOC_UI_PATHS.map(async (path) => {
      const response = path === "/" && reusableHomepage ? homepage : await get(new URL(path, baseUrl).href, {
        timeout,
        headers: { Accept: "text/html, */*" },
      });
      recordLanding(response, path);
      return response.ok && isHtmlMediaType(mediaType(response.headers)) ? pageCandidates(response) : undefined;
    })),
  ]);
  if (specHit) return specHit.result;

  // Phase 3: Merge spec URLs extracted from doc-UI HTML in path order
  const specCandidates = new Set<string>();
  // The counterpart's copy of a probed path most likely repeats that probe, so it takes only a slot nothing else needs.
  const repeatCandidates = new Set<string>();
  const scriptCandidates = new Set<string>();
  for (const page of docUiCandidates) {
    if (!page) continue;
    for (const url of page.spec) if (specCandidates.size < MAX_CANDIDATES) specCandidates.add(url);
    for (const url of page.repeats) if (!allProbedUrls.has(url)) repeatCandidates.add(url);
    if (!specCandidates.size) for (const url of page.scripts) if (scriptCandidates.size < MAX_CANDIDATES) scriptCandidates.add(url);
  }

  // Phase 3a: Fetch external Swagger UI config scripts and extract spec URLs from them
  if (!specCandidates.size && scriptCandidates.size) {
    // Each script is read as it arrives and its body let go; what it names is merged in the scripts' order.
    const named = await Promise.all([...scriptCandidates].map(async url => {
      const response = await get(url, { timeout, headers: { Accept: "*/*" } });
      const spec = new Set<string>();
      const repeats = new Set<string>();
      if (response.ok) collectCandidates(response.body, response.url, base, SPEC_URL_PATTERNS, spec, allProbedUrls, repeats);
      return { spec, repeats };
    }));
    for (const script of named) {
      for (const url of script.spec) if (specCandidates.size < MAX_CANDIDATES) specCandidates.add(url);
      for (const url of script.repeats) repeatCandidates.add(url);
    }
  }

  for (const candidate of sitemapCandidateUrls) {
    if (specCandidates.size >= MAX_CANDIDATES) break;
    const url = parseReference(candidate);
    if (!url || !sameSiteOrigin(url, base) || url.username || url.password) continue;
    url.hash = "";
    if (!allProbedUrls.has(url.href)) (repeatsProbe(url, base, allProbedUrls) ? repeatCandidates : specCandidates).add(url.href);
  }

  // Phase 3b: Fetch candidate spec URLs and validate
  const candidates = [...specCandidates, ...repeatCandidates].slice(0, MAX_CANDIDATES);
  const secondary = await probeSpecCandidates(get, detect, candidates, timeout);
  if (secondary) return secondary;

  // A catalog is a pointer, so only a validated document can earn credit.
  const catalogUrl = new URL("/.well-known/api-catalog", baseUrl).href;
  const catalog = await get(catalogUrl, {
    timeout, maxRedirects: 0, headers: { Accept: "application/linkset+json" },
  });
  if (catalog.ok) {
    const excluded = new Set([...allProbedUrls, ...scriptCandidates, ...candidates, catalogUrl]);
    const listed = catalogCandidates(catalog, excluded);
    // A catalog too large to parse may still point to a spec.
    if (listed === OVERSIZED) unavailable = true;
    else {
      const discovered = await probeSpecCandidates(get, detect, listed, timeout, catalog.url);
      if (discovered) return discovered;
    }
  }

  // Phase 4: Check spec-path responses for 401/403 (not bot_protected)
  const protectedIndex = specPathDenied.indexOf(true);
  if (protectedIndex !== -1) {
    const control = await get(new URL("milieu-openapi-control" + (SPEC_PATHS[protectedIndex].match(/\.[a-z]+$/)?.[0] ?? ""), new URL(SPEC_PATHS[protectedIndex], baseUrl)).href, {
      timeout, headers: { Accept: "application/json, application/yaml, */*" },
    });
    if (missingControl(control)) {
      return {
        check: {
          id,
          label,
          status: "partial",
          detail: "OpenAPI spec appears to exist but requires authentication",
          data: { protected: true, path: SPEC_PATHS[protectedIndex] },
        },
        detected: true,
        hasWebhooks: false,
        hasCallbacks: false,
        specText: null,
      };
    }
  }

  // Phase 6: Budget starvation is not evidence of absence — probes that
  // never ran cannot prove the spec is missing.
  if (refusal || budgetDenied || unavailable) {
    return {
      check: {
        id,
        label,
        status: "error",
        data: { measured: false },
        detail: refusal ?? (budgetDenied ? "OpenAPI discovery incomplete: scan request budget exhausted"
          : "OpenAPI discovery incomplete: one or more sources could not be fully read"),
      },
      detected: false,
      hasWebhooks: false,
      hasCallbacks: false,
      specText: null,
    };
  }

  // Phase 7: No valid spec found at any path
  return {
    check: {
      id,
      label,
      status: "fail",
      detail: "No OpenAPI spec found",
      data: { measured: true },
    },
    detected: false,
    hasWebhooks: false,
    hasCallbacks: false,
    specText: null,
  };
}

export async function withRegistry(
  local: OpenApiResult, baseUrl: string, timeout?: number, enabled = true,
): Promise<OpenApiResult> {
  if (local.detected) return local;
  const specUrl = enabled ? await lookupApisGuru(httpGet, new URL(baseUrl).hostname.replace(/\.$/, "").replace(/^www\./, ""), timeout) : undefined;
  if (!specUrl) {
    const registryState = !enabled ? "disabled" : specUrl === null ? "unlisted" : "unavailable";
    const data = { ...local.check.data, registryState };
    return { ...local, check: { ...local.check, data } };
  }
  return {
    ...local, detected: true,
    check: { id: "openapi_spec", label: "OpenAPI Spec", status: "partial",
      detail: "OpenAPI spec found via APIs.guru registry (not self-hosted on domain)",
      data: { specUrl, registry: "apis.guru", registryState: "listed" },
      why: "The registry lists an API description. Publishing a link on the product makes that description discoverable to visiting agents.",
    },
  };
}

export async function checkOpenApi(
  baseUrl: string, timeout?: number, sitemapCandidateUrls: string[] = [], registryLookup = true, homepage?: HttpSuccess,
): Promise<OpenApiResult> {
  const local = await discoverSelfHosted(baseUrl, timeout, sitemapCandidateUrls, homepage);
  return withRegistry(local, baseUrl, timeout, registryLookup);
}
