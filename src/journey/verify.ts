import { stringDigest, type ApiCase, type GroundedCase, type JourneyCase, type JsonScalar } from "./case.js";
import { decisiveAssertion, isObservedPage, type Assessment, type Assertion, type EvidenceEvent, type Verdict } from "./contracts.js";
import type { ExcerptRead } from "./excerpt.js";
import type { FinishDecision } from "./decision.js";
import { clip, normalize } from "./document.js";

/** Private observation. Only the event and selected assertion summaries enter a report. */
export interface Observation {
  event: EvidenceEvent;
  text?: string;
  excerpt?: ExcerptRead;
  clipped?: boolean;
  hiddenPath?: string;
  offeredPath?: string;
  json?: unknown;
  originalJson?: unknown;
  jsonCode?: string;
  apiAssessment?: Assessment;
}
const missing = { missing: true } as const;
const check = (
  id: string,
  verdict: Verdict,
  expected: JsonScalar,
  observed: Assertion["observed"],
  evidenceIds: string[],
  code?: string,
): Assertion => ({ id, verdict, expected, observed, evidenceIds, ...(code && { code }) });
function assess(assertions: Assertion[]): Assessment {
  const issue = decisiveAssertion(assertions);
  return { verdict: issue?.verdict ?? "pass", ...(issue && { code: issue.code }), assertions };
}
export function operational(code: string, id: string): Assessment {
  return assess([check("runtime.completion", "inconclusive", "completed", code, [id], code)]);
}
function matches(
  id: string,
  expected: JsonScalar,
  observed: Assertion["observed"],
  ids: string[],
  code: string,
): Assertion {
  return check(
    id,
    expected === observed ? "pass" : "fail",
    expected,
    observed,
    ids,
    expected === observed ? undefined : code,
  );
}
function atPointer(value: unknown, pointer: string): unknown {
  if (!pointer) return value;
  for (const raw of pointer.slice(1).split("/")) {
    const key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
function typeOf(value: unknown): string {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}
function summarize(value: unknown): Assertion["observed"] {
  if (value === undefined) return missing;
  if (typeof value === "object" && value !== null) return { type: Array.isArray(value) ? "array" : "object" };
  return value as JsonScalar;
}
export function boundAssertion(assertion: Assertion, clean: (value: string) => string): void {
  function bounded<T extends Assertion["observed"]>(value: T): T | { preview: string; sha256: string } {
    if (typeof value !== "string") return value;
    const safe = clean(value);
    if (safe === value && Buffer.byteLength(value) <= 256) return value;
    return { preview: clip(safe, 256), sha256: stringDigest(value) };
  }
  assertion.expected = bounded(assertion.expected);
  assertion.observed = bounded(assertion.observed);
}

export function verifyApi(c: ApiCase, obs: Observation): Assessment {
  if (obs.apiAssessment) return obs.apiAssessment;
  const { id, status, code } = obs.event;
  const ids = [id];
  if (code)
    return assess([check("api.status", "inconclusive", c.expect.status, status ?? missing, ids, code)]);
  const statusCheck = matches("api.status", c.expect.status, status ?? missing, ids, "STATUS_MISMATCH");
  const assertions = [statusCheck];
  if (statusCheck.verdict !== "pass") return assess(assertions);
  assertions.push(
    check("api.json", obs.jsonCode ? "fail" : "pass", "JSON", obs.jsonCode ?? "JSON", ids, obs.jsonCode),
  );
  if (obs.jsonCode) return assess(assertions);
  for (const a of c.expect.assertions) {
    const value = atPointer(obs.json, a.pointer);
    const expected = a.op === "exists" ? true : a.op === "type" ? a.type : a.value;
    const evaluate = (v: unknown) =>
      v !== undefined && (a.op === "exists" || (a.op === "type" ? typeOf(v) === a.type : v === a.value));
    if (value === undefined && obs.clipped) {
      assertions.push(
        check(a.id, "inconclusive", expected, "omitted from observation", ids, "INCOMPLETE_BODY"),
      );
      continue;
    }
    const ok = evaluate(value);
    if (Object.hasOwn(obs, "originalJson") && ok !== evaluate(atPointer(obs.originalJson, a.pointer))) {
      assertions.push(
        check(a.id, "inconclusive", expected, "sanitized observation", ids, "REDACTED_EVIDENCE"),
      );
      continue;
    }
    let observed: Assertion["observed"] = missing;
    if (value !== undefined) {
      if (a.op === "exists") observed = true;
      else if (a.op === "type") observed = typeOf(value);
      else observed = summarize(value);
    }
    assertions.push(
      check(a.id, ok ? "pass" : "fail", expected, observed, ids, ok ? undefined : "POINTER_MISMATCH"),
    );
  }
  return assess(assertions);
}
function unavailable(
  observations: Observation[],
  kind: "api" | "page",
  path: string,
): Observation | undefined {
  const reads = observations.filter((o) => o.event.kind === kind && o.event.path === path);
  // A recovered read supplies a real opportunity to cite the evidence.
  if (reads.some((o) => !o.event.code)) return undefined;
  const failed = reads.find((o) => o.event.code);
  if (failed) return failed;
  // With no successful starting document there are no link IDs to follow.
  const start = observations[0];
  return start?.event.kind === "page" &&
    start.event.code &&
    !observations.some((o) => o.event.kind === "page" && o.text !== undefined)
    ? start
    : undefined;
}
function hiddenNavigation(observations: Observation[], path: string) {
  if (observations.some(o => o.offeredPath === path || o.event.path === path)) return;
  return observations.find(o => o.hiddenPath === path);
}
function missingSource(id: string, path: string, observations: Observation[], finishId: string, requiredDocsPath?: string): Assessment {
  const kind = id === "api.evidence" ? "api" : "page";
  // An observed API response could have been cited regardless of how its path was discovered.
  const hidden = requiredDocsPath && !observations.some(o => o.event.kind === kind && o.event.path === path) ?
    hiddenNavigation(observations, requiredDocsPath) : undefined;
  const blocked = hidden ?? unavailable(observations, kind, path);
  return assess([
    check(
      id,
      blocked ? "inconclusive" : "fail",
      path,
      missing,
      [blocked?.event.id ?? finishId],
      hidden ? "LINK_LIMIT" : (blocked?.event.code ?? "MISSING_EVIDENCE"),
    ),
  ]);
}
function verifyGrounded(
  c: GroundedCase,
  d: FinishDecision,
  cited: Observation[],
  all: Observation[],
  finishId: string,
  safeAnswer: string | null,
): Assessment {
  const sources = cited.filter(
    (o) => o.event.kind === "page" && o.event.path === c.expect.sourcePath && isObservedPage(o.event),
  );
  if (!sources.length) return missingSource("docs.passage", c.expect.sourcePath, all, finishId, c.expect.sourcePath);
  const excerpt = normalize(c.expect.excerpt);
  const source =
    sources.find((o) => o.text!.includes(excerpt)) ?? sources.find((o) => o.clipped) ?? sources[0];
  const found = source.text!.includes(excerpt);
  const verdict = found ? "pass" : source.clipped ? "inconclusive" : "fail";
  const passage = check(
    "docs.passage",
    verdict,
    excerpt,
    found ? excerpt : clip(source.text!, 256),
    [source.event.id],
    verdict === "fail" ? "PASSAGE_MISMATCH" : verdict === "inconclusive" ? "INCOMPLETE_BODY" : undefined,
  );
  if (verdict === "inconclusive") return assess([passage]);
  const assertions = [
    passage,
    matches("docs.disposition", c.expect.disposition, d.disposition, [finishId], "DISPOSITION_MISMATCH"),
  ];
  if (c.expect.disposition === "answer") {
    const expected = normalize(c.expect.value);
    const original = d.answer === null ? missing : normalize(d.answer);
    const observed = safeAnswer ?? missing;
    const agrees = (expected === original) === (expected === observed);
    assertions.push(
      agrees
        ? matches("docs.value", expected, observed, [finishId], "VALUE_MISMATCH")
        : check("docs.value", "inconclusive", expected, observed, [finishId], "REDACTED_EVIDENCE"),
    );
  }
  return assess(assertions);
}
function verifyDocsExcerpt(c: ApiCase, earlier: Observation[], apiId: string): Assertion {
  const expected = normalize(c.expect.requiredDocsExcerpt!);
  const reads = earlier.filter((o) => o.event.kind === "page" && o.event.path === c.expect.requiredDocsPath);
  const match = reads.find((o) => o.excerpt?.matched !== undefined);
  if (match?.excerpt) {
    return {
      ...check("api.docs_excerpt", "pass", expected, match.excerpt.matched!, [match.event.id, apiId]),
      coverage: match.excerpt.coverage,
    };
  }
  // A complete miss cannot establish absence across a different unknown read.
  const unknown = reads.find((o) => !o.excerpt || o.excerpt.coverage !== "complete");
  const source = unknown ?? reads[0];
  const coverage = source ? (source.excerpt?.coverage ?? "unavailable") : "not-read";
  const reason = {
    complete: "DOCS_EXCERPT_MISSING",
    clipped: "INCOMPLETE_BODY",
    redacted: "REDACTED_EVIDENCE",
    unavailable: source?.event.code ?? "DOCUMENT_UNAVAILABLE",
    "not-read": "DOCS_NOT_OBSERVED",
  }[coverage];
  return {
    ...check(
      "api.docs_excerpt",
      coverage === "complete" ? "fail" : "inconclusive",
      expected,
      missing,
      source ? [source.event.id, apiId] : [apiId],
      reason,
    ),
    coverage,
  };
}
export function verifyFinish(
  c: JourneyCase,
  d: FinishDecision,
  all: Observation[],
  finishId: string,
  safeAnswer: string | null,
): Assessment {
  const cited: Observation[] = [];
  for (const id of d.evidenceIds) {
    const obs = all.find((o) => o.event.id === id);
    if (!obs)
      return assess([
        check(
          "evidence.references",
          "fail",
          "observed actor evidence",
          missing,
          [finishId],
          "MISSING_EVIDENCE",
        ),
      ]);
    cited.push(obs);
  }
  if (c.kind === "grounded_answer") return verifyGrounded(c, d, cited, all, finishId, safeAnswer);
  const apis = cited.filter((o) => o.event.kind === "api" && o.event.path === c.expect.apiPath);
  if (!apis.length) return missingSource("api.evidence", c.expect.apiPath, all, finishId, c.expect.requiredDocsPath);
  const results = apis.map((api) => {
    const checks: Assertion[] = [];
    const earlier = all.slice(0, all.indexOf(api));
    if (c.expect.requiredDocsPath) {
      const pages = earlier.filter(
        (o) => o.event.kind === "page" && o.event.path === c.expect.requiredDocsPath,
      );
      const docs = pages.find((o) => isObservedPage(o.event));
      const hidden = hiddenNavigation(earlier, c.expect.requiredDocsPath);
      const blocked = docs
        ? undefined
        : (hidden ?? unavailable(earlier, "page", c.expect.requiredDocsPath) ??
          (c.expect.requiredDocsExcerpt ? pages[0] : undefined));
      checks.push(
        check(
          "api.docs",
          docs ? "pass" : blocked ? "inconclusive" : "fail",
          c.expect.requiredDocsPath,
          docs?.event.path ?? missing,
          docs ? [docs.event.id, api.event.id] : [api.event.id, ...(blocked ? [blocked.event.id] : [])],
          docs ? undefined : hidden ? "LINK_LIMIT" : (blocked?.event.code ?? (blocked ? "DOCUMENT_UNAVAILABLE" : "DOCS_ORDER")),
        ),
      );
    }
    if (c.expect.requiredDocsExcerpt) {
      checks.push(verifyDocsExcerpt(c, earlier, api.event.id));
    }
    checks.push(...verifyApi(c, api).assertions);
    if (!checks.some((a) => a.verdict === "inconclusive"))
      checks.push(matches("api.disposition", "answer", d.disposition, [finishId], "DISPOSITION_MISMATCH"));
    return assess(checks);
  });
  return (
    results.find((r) => r.verdict === "pass") ??
    results.find((r) => r.verdict === "inconclusive") ??
    results[0]
  );
}
