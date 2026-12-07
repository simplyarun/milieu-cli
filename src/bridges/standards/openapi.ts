import { parseReference, sameSiteOrigin } from "../../utils/url.js";
import { mediaType } from "../../utils/http-types.js";
import {
  CORE_SCHEMA, EVENT_ALIAS, EVENT_DOCUMENT, EVENT_MAPPING, EVENT_POP, EVENT_SEQUENCE, YAMLException,
  constructFromEvents, defineMappingTag, mergeTag, parseEvents,
} from "js-yaml";
import {
  JSON_MAX_CONTAINERS, OVERSIZED, authDenied, isRecord, missingControl, readJson, spelledWord, unmeasured,
} from "./probe-evidence.js";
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

/** Detection's cheap gate, shared by every reader so all agree on what claims to be a spec. */
function specClaim(spec: unknown): { specType: "openapi" | "swagger"; version: string } | null {
  if (!isRecord(spec)) return null;
  const specType = "openapi" in spec ? "openapi" : "swagger";
  const version = spec[specType];
  return validVersion(specType, version) && (spec.paths === undefined || isRecord(spec.paths)) ? { specType, version } : null;
}

/** A document that claims to be a spec but is too large or too deeply nested to inspect. */
const UNINSPECTABLE = Symbol("uninspectable");
const ALIAS_LIMIT = Symbol("alias limit");
const MERGE_LIMIT = Symbol("merge key limit");
const MERGE_SEQUENCE_LIMIT = Symbol("merge sequence limit");
const REFUSAL_MESSAGES = {
  [UNINSPECTABLE]: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
  [ALIAS_LIMIT]: "OpenAPI YAML spec candidate exceeds the limit of 64 alias uses",
  [MERGE_LIMIT]: "OpenAPI YAML spec candidate exceeds the merge work limit of 10,000 mappings and keys",
  [MERGE_SEQUENCE_LIMIT]: "OpenAPI YAML spec candidate exceeds the limit of 100 mappings in a merge sequence",
};
type SpecRefusal = keyof typeof REFUSAL_MESSAGES;
/** Every document specClaim accepts names one of its keys, so a body without either word is not parsed. */
const SPEC_KEY = new RegExp(`${spelledWord("openapi")}|${spelledWord("swagger")}`);
const SPEC_CLAIM = /^[ \t]*(?:\{[ \t]*)?["']?(?:openapi["']?[ \t]*:[ \t]*["']?3\.\d+\.\d+(?:-[\w.-]+)?|swagger["']?[ \t]*:[ \t]*(?:["']?2\.0|2))["']?(?=[ \t]*(?:$|#|[,}]))/m;

/** Nesting bound for both formats: the root is level 1. js-yaml stops some styles one level sooner. */
const SPEC_MAX_DEPTH = 100;
/** Container bound for both formats. A body within the response size limit passes it only by opening one about every 21 characters. */
const SPEC_MAX_CONTAINERS = JSON_MAX_CONTAINERS;
/** Characters of JSON a spec read from YAML may come to: the most a JSON spec can be within the response size limit. */
const SPEC_MAX_TEXT = 5 * 1024 * 1024;
/**
 * YAML is bounded in nodes: a key, a value, a list entry or a collection, an anchored one counting twice. js-yaml
 * holds about 128 bytes of parser events for each and has no bound of its own, so a body is parsed only when an
 * estimate from its text is within the first bound, and its document built only when the parser's own count is
 * within the second. A spec of ordinary shape reaches the second at about 5 MiB.
 */
const YAML_MAX_ESTIMATE = 524_288;
const YAML_MAX_NODES = 393_216;

/**
 * True past either bound. A subtree shared through YAML aliases counts on every visit, so the walk ends within the
 * container bound and its recursion within the depth bound.
 */
function exceedsBounds(root: unknown): boolean {
  let containers = 0;
  function exceeds(value: unknown, level: number): boolean {
    if (level > SPEC_MAX_DEPTH) return true;
    if (value === null || typeof value !== "object") return false;
    if (++containers > SPEC_MAX_CONTAINERS) return true;
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (exceeds(value[i], level + 1)) return true;
      return false;
    }
    for (const key in value) if (exceeds((value as Record<string, unknown>)[key], level + 1)) return true;
    return false;
  }
  return exceeds(root, 1);
}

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

/** A spec-path body as a document, with the JSON text that carries it to later bridges. */
type SpecDocument = { spec: unknown; text: string };

/** Unquoted, `swagger: 2.0` is a number in YAML. True when the document held one and now holds the version. */
function quoteSwagger(document: unknown, prefix = ""): boolean {
  if (!isRecord(document) || prefix + "openapi" in document || document[prefix + "swagger"] !== 2) return false;
  document[prefix + "swagger"] = "2.0";
  return true;
}

/** Characters of its own members a root may hold and still be read for its claim. No spec's root comes near it. */
const ROOT_MAX = 65_536;

/**
 * The root object of a JSON body with its members' collections emptied and its long strings blanked: what a body
 * too large to parse claims to be, read from the text.
 */
function jsonRoot(body: string): string {
  let root = "";
  let from = 0;
  let depth = 0;
  for (let i = 0; i < body.length && root.length <= ROOT_MAX; i++) {
    const code = body.charCodeAt(i);
    if (code === 34) {
      const start = i;
      for (i++; i < body.length && body.charCodeAt(i) !== 34; i++) if (body.charCodeAt(i) === 92) i++;
      if (depth === 1 && i - start > 256) {
        root += body.slice(from, start) + '""';
        from = i + 1;
      }
    } else if (code === 123 || code === 91) {
      if (depth++ === 1) {
        root += body.slice(from, i + 1);
        // Nothing of the member's collection is copied, closed or not.
        from = body.length;
      }
    } else if ((code === 125 || code === 93) && --depth === 1) {
      from = i;
    }
  }
  return root.length + body.length - from > ROOT_MAX ? "" : root + body.slice(from);
}

/** A body that opens with a brace, read as JSON. Null when it is not JSON or claims nothing while too large to parse. */
function readJsonSpec(body: string, yaml: boolean): SpecDocument | typeof UNINSPECTABLE | null {
  let spec: unknown;
  try {
    spec = readJson(body);
    if (spec === OVERSIZED) {
      const root: unknown = JSON.parse(jsonRoot(body));
      if (yaml) quoteSwagger(root);
      return specClaim(root) ? UNINSPECTABLE : null;
    }
  } catch {
    return null;
  }
  return yaml && quoteSwagger(spec) ? { spec, text: JSON.stringify(spec) } : { spec, text: body };
}

/**
 * At least the nodes js-yaml would read from the text, counted as YAML_MAX_NODES counts them, without parsing it.
 * Every node fills a place that an indicator opens, so indicators are counted wherever they stand, in quoted text
 * and comments too: an overestimate there, and nowhere an underestimate.
 */
function yamlNodes(body: string): number {
  const blank = (code: number) => code === 32 || code === 9 || code === 10 || code === 13 || Number.isNaN(code);
  // The first document and its root.
  let nodes = 2;
  // What a comma opens: a list entry, or a key and its value once a flow mapping can be open.
  let entry = 1;
  for (let i = 0; i < body.length; i++) {
    const code = body.charCodeAt(i);
    const next = body.charCodeAt(i + 1);
    switch (code) {
      case 58: nodes += 2; break; // `:` a key and its value
      case 44: nodes += entry; break;
      case 91: if (next !== 93) nodes++; break; // `[` its first entry
      case 123: if (next !== 125) nodes += (entry = 2); break; // `{` its first key and value
      case 63: if (blank(next)) nodes += 2; break; // `? ` a key and its value
      case 38: nodes++; break; // `&` an anchor
      case 37: nodes += 2; break; // `%` a tag directive, which js-yaml keeps
      case 45: case 46: // `- ` a list entry; `---` or `...` another document and its root
        if (code === 45 && blank(next)) nodes++;
        if (next === code && body.charCodeAt(i + 2) === code) nodes += 2;
    }
  }
  return nodes;
}

// js-yaml's own mapping assigns each key to a plain object, where a key that is a small integer, as '200' is under
// `responses`, reserves an array of up to 4 KB: a spec of 30,000 operations came to more than the heap. Here every
// key takes a prefix, so none is an index, and the document is written out as JSON text instead of kept.
const KEY = "\0";
const SPEC_SCHEMA = CORE_SCHEMA.withTags(mergeTag, defineMappingTag<Record<string, unknown>>("tag:yaml.org,2002:map", {
  create: () => ({}),
  addPair(mapping, key, value) {
    if (key !== null && typeof key === "object") return "a mapping key must be a scalar";
    mapping[KEY + String(key)] = value;
    return "";
  },
  has: (mapping, key) => (key === null || typeof key !== "object") && Object.hasOwn(mapping, KEY + String(key)),
  keys: mapping => Object.keys(mapping).map(key => key.slice(KEY.length)),
  get: (mapping, key) => mapping[KEY + String(key)] ?? null,
  identify: () => false,
}));

/**
 * The JSON text of a document built with SPEC_SCHEMA, or undefined past a bound. A subtree shared through aliases
 * is written, and counted, on every visit: text has no other way to hold it.
 */
function writeJson(root: unknown, bodyLength: number): string | undefined {
  const seen = new WeakSet<object>();
  const chunks: string[] = [];
  const parts: string[] = [];
  let length = 0;
  let containers = 0;
  let visited = 0;
  let expandedAlias = false;
  let within = true;
  function put(part: string): void {
    within &&= (length += part.length) <= SPEC_MAX_TEXT;
    // Joined a few thousand at a time: held to the end, the parts of a large document outweigh its text several times.
    if (parts.push(part) === 4096) chunks.push(parts.splice(0).join(""));
  }
  function write(value: unknown, level: number): void {
    visited++;
    if (value === null || typeof value !== "object") {
      within &&= level <= SPEC_MAX_DEPTH && !(expandedAlias && visited > Math.max(100_000, bodyLength));
      return put(JSON.stringify(value));
    }
    expandedAlias ||= seen.has(value);
    seen.add(value);
    // Plain YAML cannot hold more nodes than bytes, so aliases get no more budget than an alias-free body of the same size.
    within &&= level <= SPEC_MAX_DEPTH && ++containers <= SPEC_MAX_CONTAINERS && !(expandedAlias && visited > Math.max(100_000, bodyLength));
    let separator = "";
    if (Array.isArray(value)) {
      put("[");
      for (let i = 0; within && i < value.length; i++) {
        put(separator);
        separator = ",";
        write(value[i], level + 1);
      }
      put("]");
    } else {
      put("{");
      for (const key in value) {
        if (!within) break;
        put(separator + JSON.stringify(key.slice(KEY.length)) + ":");
        separator = ",";
        write((value as Record<string, unknown>)[key], level + 1);
      }
      put("}");
    }
  }
  write(root, 1);
  return within ? chunks.join("") + parts.join("") : undefined;
}

/** A YAML body as JSON text, or its refusal reason when a claimed spec exceeds a bound. */
function yamlAsJson(body: string): string | SpecRefusal | null {
  // Nothing was built past these bounds, so only the raw text can show what the body claimed to be.
  // Best effort: a line-anchored regex cannot see YAML structure, so a nested or quoted look-alike also matches,
  // and a key that is tagged, anchored, escaped or explicit does not.
  const refused = (reason: SpecRefusal = UNINSPECTABLE) => SPEC_CLAIM.test(body) ? reason : null;
  if (yamlNodes(body) > YAML_MAX_ESTIMATE) return refused();
  let document: unknown;
  try {
    const events = parseEvents(body, { maxDepth: SPEC_MAX_DEPTH });
    let nodes = 0;
    let collections = 0;
    let documents = 0;
    for (const event of events) {
      if (event.type === EVENT_DOCUMENT) documents++;
      else if (event.type !== EVENT_POP) {
        nodes += event.type !== EVENT_ALIAS && event.anchorStart !== -1 ? 2 : 1;
        if (event.type === EVENT_SEQUENCE || event.type === EVENT_MAPPING) collections++;
      }
    }
    // A spec is one document.
    if (documents !== 1) return null;
    if (nodes > YAML_MAX_NODES || collections > SPEC_MAX_CONTAINERS) return refused();
    // The constructor reads each event once, in order. Letting each go as it is read keeps the events and the
    // document from standing in the heap together, which at the node bound is 35 MiB more than either alone.
    const once = new Proxy(events, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value === "object") Reflect.set(target, key, undefined);
        return value;
      },
    });
    [document] = constructFromEvents(once, { source: body, schema: SPEC_SCHEMA, maxAliases: 64, maxTotalMergeKeys: 10_000 });
  } catch (error) {
    // Anchored on the reason: the message quotes the lines around the error and other reasons quote tag names, all site-controlled.
    if (error instanceof YAMLException) {
      if (error.reason.startsWith("aliases exceeded maxAliases ")) return refused(ALIAS_LIMIT);
      if (error.reason.startsWith("merge keys exceeded maxTotalMergeKeys ")) return refused(MERGE_LIMIT);
      if (error.reason === "abnormal merge sequence size") return refused(MERGE_SEQUENCE_LIMIT);
      if (error.reason.startsWith("nesting exceeded maxDepth ")) return refused();
    }
    return null;
  }
  quoteSwagger(document, KEY);
  const root = isRecord(document)
    ? Object.fromEntries(["openapi", "swagger", "paths"].filter(key => KEY + key in document).map(key => [key, document[KEY + key]]))
    : null;
  if (!specClaim(root)) return null;
  // A cycle has no JSON form, so it is not a spec. Other bounds only stop inspection of a claimed spec.
  return writeJson(document, body.length) ?? (hasCycle(document) ? null : UNINSPECTABLE);
}

function readYamlSpec(body: string): SpecDocument | SpecRefusal | null {
  const text = yamlAsJson(body);
  if (typeof text !== "string") return text;
  // Parsed only here, with the document js-yaml built out of reach: the two together are more than a bridge should hold.
  // Counted as a JSON body is. The document kept no key as an index, and its text holds a subtree at every alias,
  // so maps keyed by whole numbers and repeated through aliases would parse to more than a bridge's heap.
  const spec = readJson(text);
  return spec === OVERSIZED ? UNINSPECTABLE : { spec, text };
}

/** Whether a spec-path response is read with the YAML parser. */
function readAsYaml(response: HttpSuccess, path: string): boolean {
  const ct = mediaType(response.headers);
  return YAML_TYPES.has(ct) || ct.endsWith("+yaml") || /\.ya?ml$/i.test(path);
}

function detectSpec(response: HttpSuccess, path: string): OpenApiResult | SpecRefusal | null {
  if (partialBody(response) || HTML_TYPES.has(mediaType(response.headers))) return null;
  const yaml = readAsYaml(response, path);
  const json = response.body.trimStart().startsWith("{");
  if (!yaml && !json) return null;
  // One parse of a dense body can hold over 20 times its size, and a catch-all site serves one at every spec path.
  if (!SPEC_KEY.test(response.body)) return null;
  // JSON is read as JSON at a YAML path too, to the bounds it has at a JSON path. What is not JSON is YAML there.
  const read = (json ? readJsonSpec(response.body, yaml) : null) ?? (yaml ? readYamlSpec(response.body) : null);
  if (read === null || typeof read === "symbol") return read;
  const { spec } = read;
  const claim = specClaim(spec);
  if (!claim || !isRecord(spec)) return null;
  // Unbounded, the spec could exceed what the bridges that read it can hold.
  if (exceedsBounds(spec)) return UNINSPECTABLE;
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
  const reusableHomepage = homepage && homepage.status === 200 && !partialBody(homepage) &&
    !homepage.redirects.length && URL.parse(homepage.url)?.href === rootUrl && HTML_TYPES.has(mediaType(homepage.headers));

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
      return response.ok && HTML_TYPES.has(mediaType(response.headers)) ? pageCandidates(response) : undefined;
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
