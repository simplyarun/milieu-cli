import type { DefaultTreeAdapterTypes } from "parse5";
import type { Check } from "../../core/types.js";
import { htmlElements } from "../../utils/html.js";
import { isRecord } from "../../utils/record.js";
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
};

function diagnosticName(name: string): string {
  return name.length <= MAX_NAME_LENGTH ? name : name.slice(0, MAX_NAME_LENGTH - 1) + "…";
}

export function addTypeName(names: Set<string>, raw: string): boolean {
  const name = diagnosticName(raw);
  if (names.size >= MAX_TYPE_NAMES && !names.has(name)) return false;
  names.add(name);
  return raw === name;
}

export function schemaOrgUrl(url: URL | null): boolean {
  return (url?.protocol === "https:" || url?.protocol === "http:") && url.hostname === "schema.org";
}

const NO_CONTEXT: ActiveContext = { vocabulary: null, schemaOrg: false };

/** Keep the relevant vocabulary as a short diagnostic. Graph children inherit this projection. */
function projectContext(raw: unknown): ActiveContext {
  let first: ActiveContext = NO_CONTEXT;
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    const value = isRecord(entry) ? entry["@vocab"] : entry;
    if (typeof value !== "string") continue;
    const schemaOrg = schemaOrgUrl(parseReference(value));
    if (!schemaOrg && first !== NO_CONTEXT) continue;
    const name = diagnosticName(value);
    const vocabulary = typeof entry === "string" ? name : { "@vocab": name };
    if (schemaOrg) return { vocabulary, schemaOrg };
    first = { vocabulary, schemaOrg };
  }
  return first;
}

export function extractJsonLdBlocks(elements: Iterable<DefaultTreeAdapterTypes.Element>): JsonLdEvidence {
  const blocks: JsonLdBlock[] = [];
  const schemaOrgTypes = new Set<string>();
  let blockCount = 0;
  let truncated = false;
  let schemaOrgTypesTruncated = false;
  for (const element of elements) {
    if (element.tagName !== "script") continue;
    const mime = element.attrs.find(attr => attr.name === "type")?.value.split(";")[0].trim().toLowerCase();
    if (mime !== "application/ld+json") continue;
    const text = element.childNodes.map(node => "value" in node ? node.value : "").join("");
    let value: unknown;
    try { value = JSON.parse(text.trimStart()); } catch { continue; }
    const nodes: { value: unknown; context: ActiveContext }[] = [{ value, context: NO_CONTEXT }];
    while (nodes.length) {
      const { value, context } = nodes.pop()!;
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) nodes.push({ value: value[i], context });
        continue;
      }
      if (!isRecord(value)) continue;
      const active = Object.hasOwn(value, "@context") ? projectContext(value["@context"]) : context;
      if (value["@graph"] !== undefined) nodes.push({ value: value["@graph"], context: active });
      const type = value["@type"];
      const types = Array.isArray(type) ? type : [type];
      if (!types.length || !types.every((t): t is string => typeof t === "string" && !!t.trim())) continue;
      blockCount++;
      if (active.schemaOrg) {
        for (const name of types) {
          if (!addTypeName(schemaOrgTypes, name)) schemaOrgTypesTruncated = true;
        }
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
  return { blockCount, blocks, truncated, schemaOrgTypes: [...schemaOrgTypes], schemaOrgTypesTruncated };
}

export function checkJsonLd(html: string | JsonLdEvidence): Check & { data?: JsonLdEvidence } {
  const id = "json_ld";
  const label = "JSON-LD Structured Data";
  const data = typeof html === "string" ? extractJsonLdBlocks(htmlElements(html)) : html;
  if (!data.blockCount) return { id, label, status: "fail", detail: "No JSON-LD structured data found" };
  const types = data.blocks.flatMap(block => block.type).join(", ");
  const summary = types.length <= 1024 ? types : types.slice(0, 1023) + "…";
  const detail = `${data.blockCount} JSON-LD block${data.blockCount === 1 ? "" : "s"} found: ${summary}${data.truncated ? " (sample)" : ""}`;
  return { id, label, status: "pass", detail, data };
}
