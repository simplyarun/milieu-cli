import { randomUUID } from "node:crypto";
import { getVersion } from "../core/version.js";
import { terminalText } from "../render/terminal-text.js";
import { caseFingerprint, selectTarget, stringDigest, type JourneyCase, type JourneyTarget } from "./case.js";
import {
  budgets,
  JourneyFault,
  type Assertion,
  type Attempt,
  type Control,
  type EvidenceEvent,
  type Message,
  type ModelBackend,
  type ProductResponse,
  type ProductTransport,
  type RunReport,
} from "./contracts.js";
import { actorInstructions, apiNavigationInstructions, decisionRepair, parseDecision } from "./decision.js";
import { nameFormatHint, requestedNameType } from "./name-guidance.js";
import { examineExcerpt } from "./excerpt.js";
import { clip, normalize, readDocument } from "./document.js";
import { isCanonicalPath, isDocsPath } from "./scope.js";
import { operational, verifyApi, verifyFinish, type Observation } from "./verify.js";

const elapsed = (start: number) => Math.max(0, Math.floor(performance.now() - start));
const faultCode = (err: unknown, fallback: string) =>
  err instanceof JourneyFault && /^[A-Z_]{1,64}$/.test(err.code) ? err.code : fallback;

async function limited<T>(
  parent: AbortSignal,
  ms: number,
  timeoutCode: string,
  op: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (parent.aborted) throw new JourneyFault("CANCELLED");
  if (ms <= 0) throw new JourneyFault("BUDGET_EXHAUSTED");
  const timeout = new AbortController();
  const signal = AbortSignal.any([parent, timeout.signal]);
  const timer = setTimeout(() => timeout.abort(), ms);
  const fail = () => new JourneyFault(parent.aborted ? "CANCELLED" : timeoutCode);
  let cancel: () => void = () => {};
  try {
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(fail());
      signal.addEventListener("abort", cancel, { once: true });
    });
    const result = await Promise.race([op(signal), interrupted]);
    if (signal.aborted) throw fail();
    return result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

interface RunOptions {
  target: string;
  mode: "live" | "scripted";
  repeat: number;
  backend: ModelBackend;
  transport: (maxRequests?: number) => ProductTransport;
  signal?: AbortSignal;
}
type EventDetail = Omit<EvidenceEvent, "id" | "atMs">;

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

function documentationLinkHint(rejected: unknown, links: ReadonlyMap<string, string>): string {
  if (
    !rejected || typeof rejected !== "object" ||
    !("action" in rejected) || rejected.action !== "get_api" || !("path" in rejected)
  ) return "";
  for (const [linkId, path] of links) {
    if (path === rejected.path) {
      return (
        " Your get_api path matches a documentation link already shown on the page. " +
        `To read that selected page, use open_link with linkId "${linkId}", path null, and evidenceIds []. ` +
        "Use get_api for an endpoint documented by the product."
      );
    }
  }
  return "";
}

class Execution {
  readonly events: EvidenceEvent[] = [];
  readonly observations: Observation[] = [];
  readonly links = new Map<string, string>();
  readonly start = performance.now();
  private gets = 0;
  constructor(
    private prefix: string,
    private c: JourneyCase,
    private target: JourneyTarget,
    private transport: ProductTransport,
    private signal: AbortSignal,
    private clean: (s: string) => string,
    private control = false,
  ) {}
  event(detail: EventDetail) {
    const event: EvidenceEvent = {
      ...detail,
      id: this.prefix + "-e" + (this.events.length + 1),
      atMs: elapsed(this.start),
    };
    this.events.push(event);
    return event;
  }
  private async response(url: URL): Promise<ProductResponse> {
    if (this.clean(url.href) !== url.href) throw new JourneyFault("SCOPE_DENIED");
    if (++this.gets > (this.control ? 1 : budgets.productGets)) throw new JourneyFault("BUDGET_EXHAUSTED");
    return limited(
      this.signal,
      Math.min(budgets.productMs, budgets.attemptMs - elapsed(this.start)),
      "TARGET_TIMEOUT",
      (s) => this.transport(url, s),
    );
  }
  async read(kind: "page" | "api", path: string): Promise<object> {
    const c = this.c;
    if (
      !isCanonicalPath(path) ||
      (kind === "page"
        ? !isDocsPath(path, c.scope.docsPathPrefixes)
        : c.kind !== "api_read" || !c.scope.apiPaths.includes(path)) ||
      this.clean(path) !== path
    ) {
      return this.event({ kind: "denied", code: "SCOPE_DENIED" });
    }
    const url = new URL(path, kind === "page" ? this.target.docsOrigin : this.target.apiOrigin);
    const event = this.event({ kind, path });
    const obs: Observation = { event };
    this.observations.push(obs);
    try {
      const r = await this.response(url);
      if (r.status !== null) event.status = r.status;
      if (r.code) throw new JourneyFault(r.code);
      if (r.status === null) throw new JourneyFault("TARGET_UNAVAILABLE");
      if (r.status >= 300 && r.status < 400) throw new JourneyFault("REDIRECT_BLOCKED");
      if (r.status === 429) throw new JourneyFault("TARGET_RATE_LIMIT");
      if (r.status < 200 || r.status >= 300) return event;
      if (r.body.byteLength > budgets.responseBytes) throw new JourneyFault("INCOMPLETE_BODY");
      const media = r.mediaType.split(";")[0].trim().toLowerCase();
      let source: string;
      try {
        source = new TextDecoder("utf-8", { fatal: true }).decode(r.body);
      } catch {
        if (kind === "api") {
          obs.jsonCode = "JSON_INVALID";
          return { ...event, format: obs.jsonCode };
        }
        throw new JourneyFault("DOCUMENT_ENCODING");
      }
      if (kind === "api") {
        if (!jsonMedia(media)) {
          obs.jsonCode = "MEDIA_TYPE";
          return { ...event, format: obs.jsonCode };
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(source);
        } catch {
          obs.jsonCode = "JSON_INVALID";
          return { ...event, format: obs.jsonCode };
        }
        // Preserve JSON scalar semantics: platform numbers must be finite. Reject depth
        // we cannot safely serialize or present instead of turning a valid read into a mismatch.
        const pending: Array<{ value: unknown; depth: number }> = [{ value: parsed, depth: 0 }];
        while (pending.length) {
          const { value, depth } = pending.pop()!;
          if (depth > 128 || (typeof value === "number" && !Number.isFinite(value)))
            throw new JourneyFault("JSON_LIMIT");
          if (value !== null && typeof value === "object") {
            for (const child of Object.values(value)) pending.push({ value: child, depth: depth + 1 });
          }
        }
        if (this.control) {
          obs.json = parsed;
          return event;
        }
        // Sanitize strings and keys in the serialized observation before exposing or verifying them.
        const safe = this.clean(
          JSON.stringify(parsed, (_key, v) => (typeof v === "string" ? this.clean(v) : v)),
        );
        const projected = visibleJson(JSON.parse(safe), budgets.observationBytes);
        Object.assign(obs, projected);
        obs.originalJson = parsed;
        event.preview = projected.clipped ? "Partial JSON observation" : "Complete JSON observation";
        return { ...event, json: obs.json, clipped: obs.clipped };
      }
      if (!["text/html", "text/plain", "text/markdown"].includes(media))
        throw new JourneyFault("DOCUMENT_MEDIA_TYPE");
      const doc = readDocument(source, media, url, c.scope.docsPathPrefixes, this.clean);
      const links: Array<{ linkId: string; path: string }> = [];
      let bytes = budgets.observationBytes;
      for (const path of doc.paths) {
        const linkId = this.prefix + "-l" + (this.links.size + 1);
        const cost = Buffer.byteLength(JSON.stringify({ linkId, path })) + 1;
        if (cost > Math.min(bytes, 2048)) continue;
        bytes -= cost;
        this.links.set(linkId, path);
        links.push({ linkId, path });
      }
      obs.text = clip(doc.text, bytes);
      obs.clipped = obs.text !== doc.text;
      if (c.kind === "api_read" && c.expect.requiredDocsExcerpt && path === c.expect.requiredDocsPath) {
        obs.excerpt = examineExcerpt(
          doc.original,
          doc.text,
          obs.text,
          bytes,
          c.expect.requiredDocsExcerpt,
          c.expect.apiPath,
        );
      }
      event.preview = obs.clipped ? "Partial document observation" : "Complete document observation";
      return { ...event, text: obs.text, clipped: obs.clipped, links };
    } catch (err) {
      event.code = faultCode(err, "TARGET_UNAVAILABLE");
      if (this.signal.aborted || (!this.control && event.code === "BUDGET_EXHAUSTED")) throw err;
      return event;
    }
  }
}

async function attempt(
  c: JourneyCase,
  ordinal: number,
  io: Execution,
  backend: ModelBackend,
  signal: AbortSignal,
  clean: (s: string) => string,
): Promise<Attempt> {
  const result: Attempt = {
    ordinal,
    events: io.events,
    verdict: "inconclusive",
    assertions: [],
    durationMs: 0,
    disposition: null,
    answer: null,
  };
  let corrected = false;
  try {
    const task = clean(c.prompt);
    const type = c.kind === "grounded_answer" ? requestedNameType(task) : undefined;
    const instructions = c.kind === "api_read" ? actorInstructions + "\n" + apiNavigationInstructions : actorInstructions;
    const messages: Message[] = [
      { role: "system", content: instructions },
      { role: "user", content: task },
    ];
    let feedback: object = await io.read("page", c.startPath);
    for (let i = 0; i < budgets.modelCalls; i++) {
      if (type && "kind" in feedback && feedback.kind === "page") {
        const hint = "text" in feedback && typeof feedback.text === "string" ? nameFormatHint(type, feedback.text) : "";
        messages[0] = { role: "system", content: hint ? instructions + "\n" + hint : instructions };
      }
      messages.push({ role: "user", content: JSON.stringify(feedback) });
      if (Buffer.byteLength(JSON.stringify(messages)) > budgets.historyBytes)
        throw new JourneyFault("BUDGET_EXHAUSTED");
      const rest = budgets.attemptMs - elapsed(io.start);
      const raw = await limited(
        signal,
        Math.min(budgets.modelMs, rest),
        rest <= budgets.modelMs ? "BUDGET_EXHAUSTED" : "MODEL_TIMEOUT",
        (s) => backend.decide(messages, s),
      );
      const d = parseDecision(raw);
      if (typeof d === "string") {
        const event = io.event({ kind: "error", code: "INVALID_DECISION", preview: d });
        if (corrected) {
          Object.assign(result, operational("INVALID_DECISION", event.id));
          return result;
        }
        corrected = true;
        feedback = {
          kind: "decision_correction",
          instruction:
            "The previous decision was invalid. " +
            decisionRepair[d] +
            " Submit one corrected decision using the observations already provided." +
            (d === "NAVIGATION_EVIDENCE_IDS" ? documentationLinkHint(raw, io.links) : ""),
        };
        continue;
      }
      if (d.action === "finish") {
        result.disposition = d.disposition;
        result.answer = d.answer === null ? null : normalize(clean(d.answer));
        const finish = io.event({ kind: "finish" });
        Object.assign(result, verifyFinish(c, d, io.observations, finish.id, result.answer));
        return result;
      }
      // Scope is checked before constructing any request from the model decision.
      if (d.action === "get_api") feedback = await io.read("api", d.path!);
      else {
        const path = io.links.get(d.linkId!);
        feedback = path ? await io.read("page", path) : io.event({ kind: "denied", code: "SCOPE_DENIED" });
      }
      messages.push({
        role: "assistant",
        content: JSON.stringify(d, (_key, v) => (typeof v === "string" ? clean(v) : v)),
      });
    }
    throw new JourneyFault("BUDGET_EXHAUSTED");
  } catch (err) {
    const code = signal.aborted ? "CANCELLED" : faultCode(err, "MODEL_UNAVAILABLE");
    const event = io.event({ kind: signal.aborted ? "interruption" : "error", code });
    Object.assign(result, operational(code, event.id));
    return result;
  } finally {
    result.durationMs = elapsed(io.start);
  }
}

export async function runJourney(c: JourneyCase, options: RunOptions): Promise<RunReport> {
  const { mode, repeat, backend } = options;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) throw new JourneyFault("INVALID_REPEAT");
  const target = selectTarget(c, options.target);
  const signal = options.signal ?? new AbortController().signal;
  const clean = (s: string) => terminalText(backend.redact ? backend.redact(s) : s);
  // A case containing a configured credential cannot be safely used as a target
  // or rendered with faithful case identifiers. Reject it before any product GET.
  if (backend.redact) {
    const redact = backend.redact;
    JSON.stringify(c, (key, value) => {
      if (redact(key) !== key || (typeof value === "string" && redact(value) !== value))
        throw new JourneyFault("CASE_CONTAINS_CREDENTIAL");
      return value;
    });
  }
  const start = performance.now();
  const report: RunReport = {
    schemaVersion: c.kind === "api_read" && c.expect.requiredDocsExcerpt ? 2 : 1,
    kind: "journey_run",
    mode,
    runId: randomUUID(),
    startedAt: new Date().toISOString(),
    status: "completed",
    durationMs: 0,
    caseId: c.id,
    caseKind: c.kind,
    caseFingerprint: caseFingerprint(c),
    requirements:
      c.kind === "api_read"
        ? {
            apiPath: c.expect.apiPath,
            requiredDocsPath: c.expect.requiredDocsPath ?? null,
            ...(c.expect.requiredDocsExcerpt && {
              requiredDocsExcerptDigest: stringDigest(normalize(c.expect.requiredDocsExcerpt)),
            }),
            assertionIds: c.expect.assertions.map((a) => a.id),
          }
        : { sourcePath: c.expect.sourcePath, disposition: c.expect.disposition },
    target: { ...target, name: options.target },
    runner: { version: getVersion(), policyVersion: "journeys-5", budgets },
    model: backend.identity,
    attempts: [],
    counts: { planned: repeat, pass: 0, fail: 0, inconclusive: 0, notStarted: repeat },
    control: null,
  };
  for (let n = 1; n <= repeat && !signal.aborted; n++) {
    const io = new Execution("a" + n, c, target, options.transport(budgets.productGets), signal, clean);
    report.attempts.push(await attempt(c, n, io, backend, signal, clean));
  }
  if (!signal.aborted && backend.finalize) {
    try {
      await limited(signal, budgets.modelMs, "MODEL_TIMEOUT", (s) => backend.finalize!(s));
    } catch (err) {
      if (!signal.aborted) {
        const code = faultCode(err, "MODEL_UNAVAILABLE");
        report.model = { ...backend.identity, resolved: [] };
        for (const a of report.attempts) {
          const id = "a" + a.ordinal + "-e" + (a.events.length + 1);
          a.events.push({ id, atMs: a.durationMs, kind: "error", code });
          Object.assign(a, operational(code, id));
        }
      }
    }
  }
  if (c.kind === "api_read" && !signal.aborted) {
    const io = new Execution("control", c, target, options.transport(1), signal, clean, true);
    try {
      await io.read("api", c.expect.apiPath);
      if (!signal.aborted) {
        const control: Control = { ...verifyApi(c, io.observations[0]), events: io.events };
        report.control = control;
      }
    } catch (err) {
      if (!signal.aborted) throw err;
    }
  }
  for (const a of report.attempts) report.counts[a.verdict]++;
  report.counts.notStarted = repeat - report.attempts.length;
  report.status = signal.aborted ? "cancelled" : "completed";
  report.durationMs = elapsed(start);
  function bounded<T extends Assertion["observed"]>(value: T): T | { preview: string; sha256: string } {
    if (typeof value !== "string") return value;
    const safe = clean(value);
    if (safe === value && Buffer.byteLength(value) <= 256) return value;
    return { preview: clip(safe, 256), sha256: stringDigest(value) };
  }
  for (const assessment of [...report.attempts, ...(report.control ? [report.control] : [])]) {
    for (const assertion of assessment.assertions) {
      assertion.expected = bounded(assertion.expected);
      assertion.observed = bounded(assertion.observed);
    }
  }
  // Preserve opaque identity strings exactly. Human-readable renderers sanitize them on output.
  return structuredClone(report);
}
