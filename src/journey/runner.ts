import { randomUUID } from "node:crypto";
import { getVersion } from "../core/version.js";
import { AnalysisLimitError, runAnalysisWorker } from "../utils/analysis-worker.js";
import type { JourneyBodyInput, JourneyBodyResult } from "./body-worker.js";
import { terminalText } from "../utils/terminal-text.js";
import { caseFingerprint, selectTarget, stringDigest, type JourneyCase, type JourneyTarget } from "./case.js";
import {
  budgets,
  redactLiteral,
  JourneyFault,
  type Attempt,
  type Control,
  type EvidenceEvent,
  type FaultCode,
  type Message,
  type ModelBackend,
  type ProductResponse,
  type ProductTransport,
  type RunReport,
} from "./contracts.js";
import { actorInstructions, apiNavigationInstructions, decisionRepair, parseDecision } from "./decision.js";
import { nameFormatHint, requestedNameType } from "./name-guidance.js";
import { normalize } from "./document.js";
import { isCanonicalPath, isDocsPath } from "./scope.js";
import { boundAssertion, operational, verifyApi, verifyFinish, type Observation } from "./verify.js";

const elapsed = (start: number) => Math.max(0, Math.floor(performance.now() - start));
const faultCode = (err: unknown) =>
  err instanceof JourneyFault && /^[A-Z_]{1,64}$/.test(err.code) ? err.code : "INTERNAL_ERROR";

async function limited<T>(
  parent: AbortSignal,
  ms: number,
  timeoutCode: FaultCode,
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
    private credential: string | undefined,
    private role: "actor" | "control" = "actor",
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
    if (++this.gets > (this.role === "control" ? 1 : budgets.productGets)) throw new JourneyFault("BUDGET_EXHAUSTED");
    const remaining = budgets.attemptMs - elapsed(this.start);
    return limited(
      this.signal,
      Math.min(budgets.productMs, remaining),
      remaining <= budgets.productMs ? "BUDGET_EXHAUSTED" : "TARGET_TIMEOUT",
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
      const input: JourneyBodyInput = {
        body: r.body, mediaType: r.mediaType, event, url: url.href, c, role: this.role,
        prefix: this.prefix, linkCount: this.links.size, credential: this.credential,
      };
      const result = await limited(this.signal, budgets.attemptMs - elapsed(this.start), "BUDGET_EXHAUSTED",
        (signal) => runAnalysisWorker<JourneyBodyResult>(new URL("./body-worker.js", import.meta.url), input,
          { signal, timeoutMs: 5_000 }));
      if ("fault" in result) throw new JourneyFault(result.fault);
      Object.assign(event, result.event);
      Object.assign(obs, result.observation);
      for (const { linkId, path } of result.links ?? []) this.links.set(linkId, path);
      const feedback = { ...event, ...result.feedback };
      const required = c.kind === "api_read" ? c.expect.requiredDocsPath : c.expect.sourcePath;
      if (kind === "page" && required) event.requiredLink = obs.offeredPath ? "offered" : obs.hiddenPath ? "hidden" : "absent";
      return feedback;
    } catch (err) {
      event.code = err instanceof AnalysisLimitError ? (kind === "api" ? "JSON_LIMIT" : "DOCUMENT_LIMIT") : faultCode(err);
      if (this.signal.aborted || (this.role === "actor" && event.code === "BUDGET_EXHAUSTED")) throw err;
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
        throw new JourneyFault("HISTORY_LIMIT");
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
      if (d.action === "get_api") feedback = await io.read("api", d.path);
      else {
        const path = io.links.get(d.linkId);
        feedback = path ? await io.read("page", path) : io.event({ kind: "denied", code: "SCOPE_DENIED" });
      }
      messages.push({
        role: "assistant",
        content: JSON.stringify(d, (_key, v) => (typeof v === "string" ? clean(v) : v)),
      });
    }
    throw new JourneyFault("BUDGET_EXHAUSTED");
  } catch (err) {
    const code = signal.aborted ? "CANCELLED" : faultCode(err);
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
  const credential = backend.credentialForRedaction?.();
  const clean = (s: string) => terminalText(redactLiteral(s, credential));
  // A case containing a configured credential cannot be safely used as a target
  // or rendered with faithful case identifiers. Reject it before any product GET.
  if (credential) {
    JSON.stringify(c, (key, value) => {
      if (key.includes(credential) || (typeof value === "string" && value.includes(credential)))
        throw new JourneyFault("CASE_CONTAINS_CREDENTIAL");
      return value;
    });
  }
  const start = performance.now();
  const report: RunReport = {
    schemaVersion: c.kind === "grounded_answer" ? 3 : c.expect.requiredDocsExcerpt ? 2 : 1,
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
        : {
            sourcePath: c.expect.sourcePath,
            disposition: c.expect.disposition,
            excerptDigest: stringDigest(normalize(c.expect.excerpt)),
            ...(c.expect.disposition === "answer" && { answerDigest: stringDigest(normalize(c.expect.value)) }),
          },
    target: { ...target, name: options.target },
    runner: { version: getVersion(), policyVersion: "journeys-8", budgets },
    model: backend.identity,
    attempts: [],
    counts: { planned: repeat, pass: 0, fail: 0, inconclusive: 0, notStarted: repeat },
    control: null,
  };
  for (let n = 1; n <= repeat && !signal.aborted; n++) {
    const io = new Execution("a" + n, c, target, options.transport(budgets.productGets), signal, clean, credential);
    report.attempts.push(await attempt(c, n, io, backend, signal, clean));
  }
  if (!signal.aborted && backend.finalize) {
    try {
      await limited(signal, budgets.modelMs, "MODEL_TIMEOUT", (s) => backend.finalize!(s));
    } catch (err) {
      if (!signal.aborted) {
        const code = faultCode(err);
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
    const io = new Execution("control", c, target, options.transport(1), signal, clean, credential, "control");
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
  for (const assessment of [...report.attempts, ...(report.control ? [report.control] : [])]) {
    for (const assertion of assessment.assertions) boundAssertion(assertion, clean);
  }
  // Preserve opaque identity strings exactly. Human-readable renderers sanitize them on output.
  return structuredClone(report);
}
