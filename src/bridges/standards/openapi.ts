import { parseReference } from "../../utils/url.js";
import { mediaType } from "../../utils/http-types.js";
import { load as loadYaml, CORE_SCHEMA, YAMLException } from "js-yaml";
import { authDenied, isRecord, missingControl, unmeasured } from "./probe-evidence.js";
import type { Check, HttpSuccess } from "../../core/types.js";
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
  /** Full parsed spec object when a JSON or YAML spec was read. For Bridge 4/5 consumption. */
  parsedSpec: ParsedOpenApiSpec | null;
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

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

const YAML_TYPES = new Set([
  "application/yaml",
  "text/yaml",
  "application/x-yaml",
  "application/vnd.oai.openapi",
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function validVersion(specType: string, version: unknown): version is string {
  if (specType === "swagger") return version === "2.0";
  return typeof version === "string" && /^3\.\d+\.\d+(?:-[\w.-]+)?$/.test(version);
}

function partialBody(response: HttpSuccess): boolean {
  return response.bodyIncomplete === true || response.status === 206 || response.headers["content-range"] !== undefined;
}

/** Detection's cheap gate, shared with parseYamlSpec so both agree on what claims to be a spec. */
function specClaim(spec: unknown): { specType: "openapi" | "swagger"; version: string } | null {
  if (!isRecord(spec)) return null;
  const specType = "openapi" in spec ? "openapi" : "swagger";
  const version = spec[specType];
  return validVersion(specType, version) && (spec.paths === undefined || isRecord(spec.paths)) ? { specType, version } : null;
}

/** A document that claims to be a spec but is too large or too deeply nested to inspect. */
const UNINSPECTABLE = Symbol("uninspectable");
const SPEC_CLAIM = /^["']?(?:openapi["']?[ \t]*:[ \t]*["']?3\.\d+\.\d+(?:-[\w.-]+)?|swagger["']?[ \t]*:[ \t]*(?:["']?2\.0|2))["']?(?=[ \t]*(?:$|#|[,}]))/m;

/** True when following children from `root` returns to one of its own ancestors. */
function hasCycle(root: unknown): boolean {
  const ancestors = new Set<object>();
  const done = new WeakSet<object>();
  // An explicit stack: alias jumps chain parsed nesting into paths of thousands of objects, deeper than the call stack allows.
  const stack: [object, unknown[]][] = [];
  const enter = (value: unknown): boolean => {
    if (value === null || typeof value !== "object" || done.has(value)) return false;
    if (ancestors.has(value)) return true;
    ancestors.add(value);
    stack.push([value, Object.values(value)]);
    return false;
  };
  if (enter(root)) return true;
  while (stack.length > 0) {
    const [node, children] = stack[stack.length - 1];
    if (children.length > 0) {
      if (enter(children.pop())) return true;
    } else {
      stack.pop();
      ancestors.delete(node);
      done.add(node);
    }
  }
  return false;
}

/** Count shared subtrees on every visit to bound the cost of downstream checks. */
function parseYamlSpec(body: string): unknown {
  const maxDepth = 100;
  let spec: unknown;
  try {
    spec = loadYaml(body, { schema: CORE_SCHEMA, maxDepth, maxAliases: 64 });
  } catch (error) {
    // js-yaml stops before building a document, so only the raw text can show what it claimed to be.
    // Best effort: a line-anchored regex cannot see YAML structure, so a nested or quoted look-alike also matches.
    // Anchored on the reason: the message quotes the lines around the error and other reasons quote tag names, all site-controlled.
    if (error instanceof YAMLException && /^(?:aliases exceeded maxAliases|nesting exceeded maxDepth) /.test(error.reason) && SPEC_CLAIM.test(body)) {
      return UNINSPECTABLE;
    }
    throw error;
  }
  if (isRecord(spec) && !("openapi" in spec) && spec.swagger === 2) spec.swagger = "2.0";
  if (!body.includes("*")) return spec;
  const seen = new WeakSet<object>();
  let visitedNodes = 0;
  let expandedAlias = false;
  function withinLimits(value: unknown, depth: number): boolean {
    visitedNodes++;
    if (depth > maxDepth) return false;
    if (value !== null && typeof value === "object") {
      expandedAlias ||= seen.has(value);
      seen.add(value);
    }
    // Plain YAML cannot hold more nodes than bytes, so aliases get no more budget than an alias-free body of the same size.
    if (expandedAlias && visitedNodes > Math.max(100_000, body.length)) return false;
    if (value === null || typeof value !== "object") return true;
    const container = value as Record<string, unknown>;
    for (const key in container) {
      if (!withinLimits(container[key], depth + 1)) return false;
    }
    return true;
  }
  if (withinLimits(spec, 0)) return spec;
  // A cycle has no JSON form, so it is not a spec. Other bounds only stop inspection of a claimed spec.
  return specClaim(spec) && !hasCycle(spec) ? UNINSPECTABLE : null;
}

function detectSpec(response: HttpSuccess, path: string): OpenApiResult | typeof UNINSPECTABLE | null {
  const ct = mediaType(response.headers);
  if (partialBody(response) || HTML_TYPES.has(ct)) return null;
  const yaml = YAML_TYPES.has(ct) || ct.endsWith("+yaml") || /\.ya?ml$/i.test(path);
  if (!yaml && !response.body.trimStart().startsWith("{")) return null;
  let spec: unknown;
  try {
    // The HTTP client caps response size before either parser runs.
    spec = yaml ? parseYamlSpec(response.body) : JSON.parse(response.body);
  } catch {
    return null;
  }

  if (spec === UNINSPECTABLE) return spec;
  const claim = specClaim(spec);
  if (!claim || !isRecord(spec)) return null;
  const { specType, version } = claim;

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
    detected: true, hasWebhooks, hasCallbacks, parsedSpec: spec, verifiedDocumentUrls,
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
  /["'](\/[^"']*(?:openapi|swagger)\.(?:json|yaml))["']/g,
  // 6. Generic spec URL (absolute): "https://host/path/openapi.json"
  /["'](https?:\/\/[^"']*(?:openapi|swagger)\.(?:json|yaml))["']/g,
  // 7. fetch() call to JSON/YAML (Flasgger pattern): fetch("/spec.json")
  /fetch\(\s*["']([^"']+\.(?:json|yaml))["']\s*\)/g,
  // 8. Unquoted spec URLs in JS (template literals, config strings)
  /(https?:\/\/[^\s,`"'<>]+(?:openapi|swagger)\.(?:json|yaml))|https?:\/\/[^\s,`"'<>]*/g,
];

// The quoted value runs to the next quote, so testing it for "swagger" once avoids nested backtracking.
const SCRIPT_URL_PATTERNS = [/<script[^<>]+src=["']((?=[^"']*swagger)[^"']*\.js)["']/gi];
const MAX_CANDIDATES = 3;

/** Keep only same-origin candidates that might actually be fetched. */
function collectCandidates(
  body: string, pageUrl: string, patterns: RegExp[], candidates: Set<string>, excluded?: Set<string>,
): void {
  if (candidates.size >= MAX_CANDIDATES) return;
  const origin = new URL(pageUrl).origin;
  for (const pattern of patterns) {
    for (const match of body.matchAll(pattern)) {
      if (match[1] === undefined) continue;
      const url = parseReference(match[1], pageUrl);
      if (url?.origin !== origin || !["https:", "http:"].includes(url.protocol) || url.username || url.password) continue;
      url.hash = "";
      if (excluded?.has(url.href)) continue;
      candidates.add(url.href);
      if (candidates.size >= MAX_CANDIDATES) return;
    }
  }
}

/** Read only machine-description targets from an RFC 9727 JSON Linkset. */
function catalogCandidates(response: HttpSuccess, excluded: Set<string>): string[] {
  if (mediaType(response.headers) !== "application/linkset+json") return [];
  let catalog: unknown;
  try {
    catalog = JSON.parse(response.body);
  } catch {
    return [];
  }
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
  const responses = await Promise.all(urls.map(url =>
    get(url, {
      timeout,
      ...(catalogUrl ? { maxRedirects: 0 } : {}),
      headers: { Accept: "application/json, application/yaml, */*" },
    }),
  ));
  for (const [i, response] of responses.entries()) {
    if (!response.ok) continue;
    const spec = detect(response, new URL(urls[i]).pathname);
    if (spec) {
      if (catalogUrl) {
        const catalog = new URL(catalogUrl);
        const published = new URL(urls[i]);
        const target = published.origin + published.pathname;
        const safe = !catalog.search && !catalog.username && !catalog.password &&
          !published.search && !published.username && !published.password && spec.verifiedDocumentUrls?.includes(target);
        spec.check.data = { ...spec.check.data, source: "api-catalog",
          ...(safe ? { catalogRoute: { source: catalog.origin + catalog.pathname, target } } : {}) };
      }
      return spec;
    }
  }
  return null;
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
    const parsed: unknown = JSON.parse(result.body);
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
 * Inspect common spec and UI paths, same-origin UI/sitemap candidates, and the API catalog.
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
  let uninspectable = false;
  const detect = (response: HttpSuccess, path: string) => {
    const result = detectSpec(response, path);
    if (result !== UNINSPECTABLE) return result;
    uninspectable = true;
    return null;
  };

  const rootUrl = new URL("/", baseUrl).href;
  const reusableHomepage = homepage && homepage.status === 200 && !partialBody(homepage) &&
    !homepage.redirects.length && URL.parse(homepage.url)?.href === rootUrl && HTML_TYPES.has(mediaType(homepage.headers));

  // Fetch the candidate paths concurrently, reusing a complete HTML homepage when available.
  const responses = await Promise.all([
    ...SPEC_PATHS.map((path) =>
      get(new URL(path, baseUrl).href, {
        timeout,
        headers: { Accept: "application/json, application/yaml, */*" },
      }),
    ),
    ...DOC_UI_PATHS.map((path) =>
      path === "/" && reusableHomepage ? homepage : get(new URL(path, baseUrl).href, {
        timeout,
        headers: { Accept: "text/html, */*" },
      }),
    ),
  ]);

  const specPathResponses = responses.slice(0, SPEC_PATHS.length);
  const docUiResponses = responses.slice(SPEC_PATHS.length);

  // Phase 2: Check spec-path responses for direct spec hits
  for (let i = 0; i < specPathResponses.length; i++) {
    const response = specPathResponses[i];
    if (!response.ok) continue;
    const result = detect(response, SPEC_PATHS[i]);
    if (result) return result;
  }

  // Phase 3: Check doc-UI-path responses for HTML with extractable spec URLs
  const origin = new URL(baseUrl).origin;
  const allProbedUrls = new Set(ALL_PATHS.map((p) => new URL(p, baseUrl).href));
  const specCandidates = new Set<string>();
  const scriptCandidates = new Set<string>();

  for (let i = 0; i < docUiResponses.length; i++) {
    const response = docUiResponses[i];
    if (!response.ok) continue;

    const ct = mediaType(response.headers);
    if (!HTML_TYPES.has(ct)) continue;

    const pageUrl = new URL(DOC_UI_PATHS[i], baseUrl).href;

    // Extract spec URLs directly from HTML
    collectCandidates(response.body, pageUrl, SPEC_URL_PATTERNS, specCandidates, allProbedUrls);
    if (!specCandidates.size) collectCandidates(response.body, pageUrl, SCRIPT_URL_PATTERNS, scriptCandidates);
  }

  // Phase 3a: Fetch external Swagger UI config scripts and extract spec URLs from them
  if (!specCandidates.size && scriptCandidates.size) {
    const scriptUrls = [...scriptCandidates];
    const scriptResponses = await Promise.all(
      scriptUrls.map((url) =>
        get(url, {
          timeout,
          headers: { Accept: "*/*" },
        }),
      ),
    );

    for (let i = 0; i < scriptResponses.length; i++) {
      const response = scriptResponses[i];
      if (!response.ok) continue;

      collectCandidates(response.body, scriptUrls[i], SPEC_URL_PATTERNS, specCandidates, allProbedUrls);
    }
  }

  for (const candidate of sitemapCandidateUrls) {
    if (specCandidates.size >= MAX_CANDIDATES) break;
    const url = parseReference(candidate);
    if (url?.origin !== origin || !["https:", "http:"].includes(url.protocol) || url.username || url.password) continue;
    url.hash = "";
    if (!allProbedUrls.has(url.href)) specCandidates.add(url.href);
  }

  // Phase 3b: Fetch candidate spec URLs and validate
  const secondary = await probeSpecCandidates(get, detect, [...specCandidates], timeout);
  if (secondary) return secondary;

  // A catalog is a pointer, so only a validated document can earn credit.
  const catalogUrl = new URL("/.well-known/api-catalog", origin).href;
  const catalog = await get(catalogUrl, {
    timeout, maxRedirects: 0, headers: { Accept: "application/linkset+json" },
  });
  if (catalog.ok) {
    const excluded = new Set([...allProbedUrls, ...scriptCandidates, ...specCandidates, catalogUrl]);
    const discovered = await probeSpecCandidates(get, detect, catalogCandidates(catalog, excluded), timeout, catalog.url);
    if (discovered) return discovered;
  }

  // Phase 4: Check spec-path responses for 401/403 (not bot_protected)
  const protectedIndex = specPathResponses.findIndex(authDenied);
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
        parsedSpec: null,
      };
    }
  }

  // Phase 6: Budget starvation is not evidence of absence — probes that
  // never ran cannot prove the spec is missing.
  if (uninspectable || budgetDenied || unavailable) {
    return {
      check: {
        id,
        label,
        status: "error",
        data: { measured: false },
        detail: uninspectable ? "OpenAPI spec candidate found but too large or too deeply nested to inspect"
          : budgetDenied ? "OpenAPI discovery incomplete: scan request budget exhausted"
          : "OpenAPI discovery incomplete: one or more sources could not be fully read",
      },
      detected: false,
      hasWebhooks: false,
      hasCallbacks: false,
      parsedSpec: null,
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
    parsedSpec: null,
  };
}

export async function withRegistry(
  local: OpenApiResult, baseUrl: string, timeout?: number, enabled = true,
): Promise<OpenApiResult> {
  if (local.detected) return local;
  const specUrl = enabled ? await lookupApisGuru(httpGet, new URL(baseUrl).hostname, timeout) : undefined;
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
