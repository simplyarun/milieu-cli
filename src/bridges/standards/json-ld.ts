import { redactReportText } from "../../core/report-privacy.js";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { Check } from "../../core/types.js";
import { htmlElements } from "../../utils/html.js";
import { isRecord } from "../../utils/record.js";
import { OVERSIZED, readJson } from "../../utils/bounded-json.js";
import { parseReference } from "../../utils/url.js";

const MAX_BLOCKS = 32;
const MAX_TYPES_PER_BLOCK = 8;
const MAX_TYPE_NAMES = 32;
const MAX_NAME_LENGTH = 160;

type Vocabulary = string | { "@vocab": string } | null;
interface ActiveContext {
  vocabulary: Vocabulary;
  schemaOrg: boolean;
}
interface JsonLdBlock {
  type: string | string[];
  context: Vocabulary;
}
type JsonLdEvidence = {
  blockCount: number;
  blocks: JsonLdBlock[];
  truncated: boolean;
  schemaOrgTypes: string[];
  schemaOrgTypesTruncated: boolean;
  /** A block was too large to parse, so the blocks and types found are not all the page holds. */
  oversized?: true;
};

function diagnosticName(raw: string): string {
  // Remove credentials before clipping could separate them from the @ delimiter.
  const name = redactReportText(raw);
  return name.length <= MAX_NAME_LENGTH ? name : name.slice(0, MAX_NAME_LENGTH - 1) + "…";
}

export function addTypeName(names: Set<string>, raw: string): boolean {
  const name = diagnosticName(raw);
  if (names.size >= MAX_TYPE_NAMES && !names.has(name)) return false;
  names.add(name);
  return raw === name;
}

export function schemaOrgUrl(url: URL | null, includeWww = false): boolean {
  return (url?.protocol === "https:" || url?.protocol === "http:") &&
    (url.hostname === "schema.org" || (includeWww && url.hostname === "www.schema.org"));
}

const NO_CONTEXT: ActiveContext = { vocabulary: null, schemaOrg: false };

/** Keep the relevant vocabulary as a short diagnostic. Graph children inherit this projection. */
function projectContext(raw: unknown, inherited: ActiveContext): ActiveContext {
  let local: ActiveContext | undefined;
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    const value = isRecord(entry) ? entry["@vocab"] : entry;
    if (value === null) { local = NO_CONTEXT; continue; }
    if (typeof value !== "string") continue;
    const schemaOrg = schemaOrgUrl(parseReference(value), true);
    if (local?.schemaOrg || (!schemaOrg && local && local !== NO_CONTEXT)) continue;
    const name = diagnosticName(value);
    const vocabulary = typeof entry === "string" ? name : { "@vocab": name };
    local = { vocabulary, schemaOrg };
  }
  return local ?? inherited;
}

/**
 * The text of each JSON-LD script. A page's tree can take half a bridge's heap and so can one block once it is
 * parsed, so the text is read apart from the parsing: a caller that holds the tree lets it go between the two.
 */
export function jsonLdScripts(elements: Iterable<DefaultTreeAdapterTypes.Element>): string[] {
  const scripts: string[] = [];
  for (const element of elements) {
    if (element.tagName !== "script") continue;
    const mime = element.attrs.find(attr => attr.name === "type")?.value.split(";")[0].trim().toLowerCase();
    if (mime === "application/ld+json") scripts.push(element.childNodes.map(node => "value" in node ? node.value : "").join(""));
  }
  return scripts;
}

export function extractJsonLdBlocks(scripts: Iterable<string>): JsonLdEvidence {
  const blocks: JsonLdBlock[] = [];
  const schemaOrgTypes = new Set<string>();
  let blockCount = 0;
  let truncated = false;
  let schemaOrgTypesTruncated = false;
  let oversized = false;
  for (const text of scripts) {
    let value: unknown;
    try { value = readJson(text.trimStart()); } catch { continue; }
    if (value === OVERSIZED) {
      oversized = true;
      continue;
    }
    const nodes: { value: unknown; context: ActiveContext }[] = [{ value, context: NO_CONTEXT }];
    while (nodes.length) {
      const { value, context } = nodes.pop()!;
      if (Array.isArray(value)) {
        // Only what can hold a type is queued: a list of a million numbers would queue a million entries.
        for (let i = value.length - 1; i >= 0; i--) if (typeof value[i] === "object") nodes.push({ value: value[i], context });
        continue;
      }
      if (!isRecord(value)) continue;
      const active = Object.hasOwn(value, "@context") ? projectContext(value["@context"], context) : context;
      if (value["@graph"] !== undefined) nodes.push({ value: value["@graph"], context: active });
      const type = value["@type"];
      const types = Array.isArray(type) ? type : [type];
      if (!types.length || !types.every((t): t is string => typeof t === "string" && !!t.trim())) continue;
      blockCount++;
      for (const rawType of types) {
        let name = rawType;
        if (/^https?:/i.test(rawType)) {
          const url = parseReference(rawType);
          if (!url || !schemaOrgUrl(url, true) || url.href !== url.origin + url.pathname) continue;
          name = url.pathname.slice(url.pathname.lastIndexOf("/") + 1);
          if (!name) continue;
        } else if (!active.schemaOrg) continue;
        if (!addTypeName(schemaOrgTypes, name)) schemaOrgTypesTruncated = true;
      }
      if (blocks.length < MAX_BLOCKS) {
        const sample = types.slice(0, MAX_TYPES_PER_BLOCK).map(diagnosticName);
        truncated ||= types.length > sample.length || sample.some((name, i) => name !== types[i]);
        blocks.push({ type: Array.isArray(type) ? sample : sample[0], context: active.vocabulary });
      } else {
        truncated = true;
      }
    }
  }
  return { blockCount, blocks, truncated: truncated || oversized, schemaOrgTypes: [...schemaOrgTypes], schemaOrgTypesTruncated, ...(oversized && { oversized }) };
}

export function checkJsonLd(html: string | JsonLdEvidence): Check & { data?: JsonLdEvidence } {
  const id = "json_ld";
  const label = "JSON-LD Structured Data";
  const data = typeof html === "string" ? extractJsonLdBlocks(jsonLdScripts(htmlElements(html))) : html;
  if (!data.blockCount) {
    return data.oversized ? { id, label, status: "error", detail: "JSON-LD block too large to inspect", data }
      : { id, label, status: "fail", detail: "No JSON-LD structured data found" };
  }
  const types = data.blocks.flatMap(block => block.type).join(", ");
  const summary = types.length <= 1024 ? types : types.slice(0, 1023) + "…";
  const detail = `${data.blockCount} JSON-LD block${data.blockCount === 1 ? "" : "s"} found: ${summary}${data.truncated ? " (sample)" : ""}`;
  return { id, label, status: "pass", detail, data };
}
