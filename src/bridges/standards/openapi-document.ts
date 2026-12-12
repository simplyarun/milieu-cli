import {
  CORE_SCHEMA, EVENT_ALIAS, EVENT_DOCUMENT, EVENT_MAPPING, EVENT_POP, EVENT_SEQUENCE, YAMLException,
  constructFromEvents, defineMappingTag, mergeTag, parseEvents,
} from "js-yaml";
import { JSON_MAX_CONTAINERS, OVERSIZED, readJson, spelledWord } from "../../utils/bounded-json.js";
import { isRecord } from "../../utils/record.js";

function validVersion(specType: string, version: unknown): version is string {
  if (specType === "swagger") return version === "2.0";
  return typeof version === "string" && /^3\.\d+\.\d+(?:-[\w.-]+)?$/.test(version);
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
export const REFUSAL_MESSAGES = {
  [UNINSPECTABLE]: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
  [ALIAS_LIMIT]: "OpenAPI YAML spec candidate exceeds the limit of 64 alias uses",
  [MERGE_LIMIT]: "OpenAPI YAML spec candidate exceeds the merge work limit of 10,000 mappings and keys",
  [MERGE_SEQUENCE_LIMIT]: "OpenAPI YAML spec candidate exceeds the limit of 100 mappings in a merge sequence",
};
export type SpecRefusal = keyof typeof REFUSAL_MESSAGES;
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

/** A non-spec is a miss. A recognizable document beyond the work limits is unread evidence. */
export function readOpenApiDocument(body: string, yaml: boolean) {
  const json = body.trimStart().startsWith("{");
  if (!yaml && !json) return null;
  // One parse of a dense body can hold over 20 times its size, and a catch-all site serves one at every spec path.
  if (!SPEC_KEY.test(body)) return null;
  // JSON is read as JSON at a YAML path too, to the bounds it has at a JSON path. What is not JSON is YAML there.
  const read = (json ? readJsonSpec(body, yaml) : null) ?? (yaml ? readYamlSpec(body) : null);
  if (read === null || typeof read === "symbol") return read;
  const { spec } = read;
  const claim = specClaim(spec);
  if (!claim || !isRecord(spec)) return null;
  // Unbounded, the spec could exceed what the bridges that read it can hold.
  if (exceedsBounds(spec)) return UNINSPECTABLE;
  return { ...claim, spec, text: read.text };
}
