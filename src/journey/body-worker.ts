import { workerData } from "node:worker_threads";
import { finishAnalysis } from "../utils/analysis-worker-entry.js";
import { HtmlLimitError } from "../utils/html.js";
import { terminalText } from "../utils/terminal-text.js";
import type { ApiCase, JourneyCase } from "./case.js";
import { budgets, documentPreview, JourneyFault, jsonPreview, redactLiteral, type EvidenceEvent, type FaultCode } from "./contracts.js";
import { readDocument, clip } from "./document.js";
import { examineExcerpt } from "./excerpt.js";
import { boundAssertion, verifyApi, type Observation } from "./verify.js";

export interface JourneyBodyInput {
  body: Uint8Array;
  mediaType: string;
  event: EvidenceEvent;
  url: string;
  c: JourneyCase;
  role: "actor" | "control";
  prefix: string;
  linkCount: number;
  credential?: string;
}
type Link = { linkId: string; path: string };
export type JourneyBodyResult = { fault: FaultCode } | {
  event: EvidenceEvent;
  observation: Partial<Omit<Observation, "event" | "originalJson" | "json">>;
  links?: Link[];
  feedback?: object;
};

/** A clipped API observation presents only complete top-level entries that fit.
 * Its verifier can use those entries, but cannot infer that omitted keys are missing. */
function visibleJson(value: unknown, limit: number): { json?: unknown; clipped: boolean } {
  if (Buffer.byteLength(JSON.stringify(value)) <= limit) return { json: value, clipped: false };
  if (!value || typeof value !== "object") return { clipped: true };
  let left = limit - 2;
  if (Array.isArray(value)) {
    const prefix: unknown[] = [];
    for (const el of value) {
      const cost = Buffer.byteLength(JSON.stringify(el)) + Number(prefix.length > 0);
      if (cost > left) break;
      left -= cost;
      prefix.push(el);
    }
    return { json: prefix, clipped: true };
  }
  const fields: Record<string, unknown> = Object.create(null);
  for (const [key, el] of Object.entries(value)) {
    const cost = Buffer.byteLength(JSON.stringify(key)) + Buffer.byteLength(JSON.stringify(el)) + 2;
    if (cost > left) break;
    fields[key] = el;
    left -= cost;
  }
  return { json: fields, clipped: true };
}
const jsonMedia = (media: string) => /^application\/(?:json|[a-z0-9!#$&^_.+-]+\+json)$/.test(media);

function readApi(c: ApiCase, obs: Observation, source: string, media: string,
  role: JourneyBodyInput["role"], clean: (text: string) => string): JourneyBodyResult {
  if (!jsonMedia(media)) obs.jsonCode = "MEDIA_TYPE";
  else {
    try { obs.originalJson = JSON.parse(source); }
    catch { obs.jsonCode = "JSON_INVALID"; }
  }
  if (obs.jsonCode) return { event: obs.event, observation: { jsonCode: obs.jsonCode }, feedback: { format: obs.jsonCode } };

  const parsed = obs.originalJson;
  const pending: Array<{ value: unknown; depth: number }> = [{ value: parsed, depth: 0 }];
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (depth > 128 || (typeof value === "number" && !Number.isFinite(value))) throw new JourneyFault("JSON_LIMIT");
    if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
    }
  }
  let feedback: object | undefined;
  if (role === "control") {
    obs.json = parsed;
  } else {
    // Sanitize strings and keys before exposing or verifying them.
    const safe = clean(JSON.stringify(parsed, (_key, value) => typeof value === "string" ? clean(value) : value));
    const projected = visibleJson(JSON.parse(safe), budgets.observationBytes);
    Object.assign(obs, projected);
    obs.event.preview = jsonPreview(projected.clipped);
    feedback = projected;
  }
  // Compare both the original and the actor-visible values inside this worker.
  // Only bounded assertions and the actor's projection cross back to the runner.
  const apiAssessment = verifyApi(c, obs);
  for (const assertion of apiAssessment.assertions) boundAssertion(assertion, clean);
  return { event: obs.event, observation: { apiAssessment }, feedback };
}

function readPage(input: JourneyBodyInput, source: string, media: string, clean: (text: string) => string): JourneyBodyResult {
  if (!["text/html", "text/plain", "text/markdown"].includes(media)) throw new JourneyFault("DOCUMENT_MEDIA_TYPE");
  const { c, event } = input;
  const doc = readDocument(source, media, new URL(input.url), c.scope.docsPathPrefixes, clean);
  const links: Link[] = [];
  const observation: Partial<Observation> = {};
  let bytes = budgets.observationBytes;
  const requiredPath = c.kind === "api_read" ? c.expect.requiredDocsPath : c.expect.sourcePath;
  for (const path of doc.paths) {
    const linkId = input.prefix + "-l" + (input.linkCount + links.length + 1);
    const cost = Buffer.byteLength(JSON.stringify({ linkId, path })) + 1;
    if (links.length >= budgets.links || cost > Math.min(bytes, 2048)) {
      event.linksTruncated = true;
      if (path === requiredPath) observation.hiddenPath = path;
      continue;
    }
    if (path === requiredPath) observation.offeredPath = path;
    bytes -= cost;
    links.push({ linkId, path });
  }
  const text = clip(doc.text, bytes);
  const clipped = text !== doc.text;
  if (c.kind === "api_read" && c.expect.requiredDocsExcerpt && event.path === c.expect.requiredDocsPath) {
    observation.excerpt = examineExcerpt(doc.original, doc.text, text, bytes, c.expect.requiredDocsExcerpt, c.expect.apiPath);
  }
  event.preview = documentPreview(clipped);
  return { event, observation: { ...observation, text, clipped }, links, feedback: { text, clipped, links } };
}

function analyze(input: JourneyBodyInput): JourneyBodyResult {
  const { c, body, event } = input;
  const clean = (s: string) => terminalText(redactLiteral(s, input.credential));
  const media = input.mediaType.split(";")[0].trim().toLowerCase();
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    if (event.kind === "api") return { event, observation: { jsonCode: "JSON_INVALID" }, feedback: { format: "JSON_INVALID" } };
    return { fault: "DOCUMENT_ENCODING" };
  }
  try {
    if (event.kind === "api" && c.kind === "api_read") return readApi(c, { event }, source, media, input.role, clean);
    return readPage(input, source, media, clean);
  } catch (error) {
    if (error instanceof JourneyFault) return { fault: error.code };
    if (error instanceof HtmlLimitError) return { fault: "DOCUMENT_LIMIT" };
    // Parser exceptions can quote the response or a credential-bearing value.
    return { fault: "INTERNAL_ERROR" };
  }
}

finishAnalysis(analyze(workerData));
