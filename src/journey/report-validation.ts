import { canonicalJson, fields, isIdentifier, isScalar, nonempty, readJsonFile, record, stringDigest } from './case.js';
import { budgets, decisiveAssertion, documentPreview, isObservedPage, jsonPreview, type Assertion, type Control, type EvidenceEvent, type RunReport, type Verdict } from './contracts.js';
import { containsRoute } from './excerpt.js';
import { canonicalOrigin, isCanonicalPath } from './scope.js';

function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Error('invalid journey report: ' + detail);
}
function integer(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}
function duration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function verdict(value: unknown): value is Verdict {
  return value === 'pass' || value === 'fail' || value === 'inconclusive';
}
function code(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0 && /^[A-Z]/u.test(value) && !/[^A-Z0-9_]/u.test(value);
}
function reasonConsistent(obj: Record<string, unknown>): boolean {
  return obj.verdict === 'pass' ? obj.code === undefined : code(obj.code);
}
function list(value: unknown, name: string): unknown[] {
  check(Array.isArray(value), name + ' must be an array');
  return value;
}

function validateEvents(value: unknown, prefix: string, requireLinkEvidence = false): EvidenceEvent[] {
  let lastTime = 0;
  const types = ['page', 'api', 'finish', 'denied', 'interruption', 'error'];
  return list(value, 'events').map((entry, index) => {
    const event = record(entry, 'event');
    fields(event, 'event', ['id', 'kind', 'atMs'], ['path', 'status', 'code', 'preview', 'linksTruncated', 'requiredLink']);
    check(event.id === prefix + '-e' + (index + 1), 'incorrect event ID or order');
    check(typeof event.kind === 'string' && types.includes(event.kind), 'unknown event kind');
    check(duration(event.atMs) && event.atMs >= lastTime, 'event time is out of sequence');
    lastTime = event.atMs;
    if (event.kind === 'api' || event.kind === 'page') check(isCanonicalPath(event.path), 'missing or noncanonical request path');
    if ('path' in event) check(isCanonicalPath(event.path), 'noncanonical event path');
    if ('status' in event) check(integer(event.status, 100, 599) && ['api', 'page'].includes(event.kind), 'invalid HTTP status');
    if ('linksTruncated' in event) check(event.kind === 'page' && event.linksTruncated === true, 'invalid navigation limit');
    if ('code' in event) check(code(event.code), 'invalid event code');
    if ('preview' in event) check(typeof event.preview === 'string', 'invalid event preview');
    const checked = event as unknown as EvidenceEvent;
    if ('requiredLink' in event || (requireLinkEvidence && isObservedPage(checked))) {
      check(isObservedPage(checked) && (event.requiredLink === 'offered' || event.requiredLink === 'absent' ||
        (event.requiredLink === 'hidden' && event.linksTruncated)), 'invalid required link evidence');
    }
    return checked;
  });
}

function validateSummary(value: unknown, observed: boolean): void {
  if (isScalar(value)) return;
  const obj = record(value, 'assertion value');
  if (observed && Object.hasOwn(obj, 'missing')) {
    fields(obj, 'missing value', ['missing']);
    check(obj.missing === true, 'invalid missing marker');
  } else if (observed && Object.hasOwn(obj, 'type')) {
    fields(obj, 'type summary', ['type']);
    check(obj.type === 'array' || obj.type === 'object', 'invalid type summary');
  } else {
    fields(obj, 'string summary', ['sha256', 'preview']);
    check(typeof obj.sha256 === 'string' && obj.sha256.length === 64 && !/[^0-9a-f]/u.test(obj.sha256) &&
      typeof obj.preview === 'string' && Buffer.byteLength(obj.preview) <= 256, 'invalid bounded string summary');
  }
}

function sameValue(expected: unknown, observed: unknown): boolean {
  return canonicalJson(expected) === canonicalJson(observed);
}

/** For fields already present in the report, match the full recorded value
 * against either its exact scalar or its bounded UTF-8 digest. */
function represents(value: Assertion['observed'], original: string | null): boolean {
  if (original === null) return sameValue(value, { missing: true });
  return value === original || (value !== null && typeof value === 'object' && 'sha256' in value &&
    value.sha256 === stringDigest(original));
}

function validateAssertions(value: unknown, events: EvidenceEvent[]): Assertion[] {
  const ids = new Set<string>();
  const localEvents = new Set(events.map(e => e.id));
  const assertions = list(value, 'assertions');
  check(assertions.length > 0, 'empty assessment');
  return assertions.map(entry => {
    const assertion = record(entry, 'assertion');
    fields(assertion, 'assertion', ['id', 'verdict', 'expected', 'observed', 'evidenceIds'], ['code', 'coverage']);
    check(!('coverage' in assertion) || assertion.id === 'api.docs_excerpt', 'unexpected assertion coverage');
    const id = nonempty(assertion.id, 'assertion id');
    check(!ids.has(id), 'duplicate assertion ID');
    ids.add(id);
    check(verdict(assertion.verdict) && reasonConsistent(assertion), 'invalid assertion verdict or reason');
    validateSummary(assertion.expected, false);
    validateSummary(assertion.observed, true);
    const refs = list(assertion.evidenceIds, 'evidenceIds');
    check(new Set(refs).size === refs.length && refs.every(ref => typeof ref === 'string' && localEvents.has(ref)),
      'assertion references missing, duplicated, or foreign evidence');
    check(assertion.verdict !== 'pass' || refs.length > 0, 'passing assertion has no evidence');
    return assertion as unknown as Assertion;
  });
}

function validateAssessment(obj: Record<string, unknown>, events: EvidenceEvent[]): Assertion[] {
  check(verdict(obj.verdict) && reasonConsistent(obj), 'invalid assessment verdict or code');
  const assertions = validateAssertions(obj.assertions, events);
  const decisive = decisiveAssertion(assertions);
  check(obj.verdict === (decisive?.verdict ?? 'pass') && obj.code === decisive?.code, 'assessment contradicts its assertions');
  return assertions;
}

type Requirements = RunReport['requirements'];
type ApiRequirements = Extract<Requirements, { apiPath: string }>;
function readRequirements(value: unknown, api: boolean, version: RunReport['schemaVersion']): Requirements {
  const req = record(value, 'requirements');
  if (!api) {
    check(version !== 2, 'v2 requires a documented API excerpt');
    const digests = version === 3 ? ['excerptDigest', ...(req.disposition === 'answer' ? ['answerDigest'] : [])] : [];
    fields(req, 'grounded requirements', ['sourcePath', 'disposition', ...digests]);
    check(digests.every(key => typeof req[key] === 'string' && /^[a-f0-9]{64}$/u.test(req[key])), 'invalid grounded expectation digest');
    check(isCanonicalPath(req.sourcePath) && (req.disposition === 'answer' || req.disposition === 'clarify' || req.disposition === 'stop'), 'invalid grounded requirements');
    return { sourcePath: req.sourcePath, disposition: req.disposition,
      ...(typeof req.excerptDigest === 'string' && { excerptDigest: req.excerptDigest }),
      ...(typeof req.answerDigest === 'string' && { answerDigest: req.answerDigest }) };
  }
  check(version !== 3, 'v3 requires grounded expectations');
  fields(req, 'API requirements', ['apiPath', 'requiredDocsPath', 'assertionIds', ...(version === 2 ? ['requiredDocsExcerptDigest'] : [])]);
  const ids = list(req.assertionIds, 'assertion IDs');
  check(isCanonicalPath(req.apiPath) && (req.requiredDocsPath === null || isCanonicalPath(req.requiredDocsPath)) &&
    ids.length >= 1 && ids.length <= 10 && ids.every(isIdentifier) && new Set(ids).size === ids.length, 'invalid API requirements');
  const digest = req.requiredDocsExcerptDigest;
  if (version === 2) check(req.requiredDocsPath !== null && typeof digest === 'string' && digest.length === 64 &&
    !/[^0-9a-f]/u.test(digest), 'invalid required docs excerpt digest');
  return { apiPath: req.apiPath, requiredDocsPath: req.requiredDocsPath, assertionIds: ids,
    ...(typeof digest === 'string' && { requiredDocsExcerptDigest: digest }) };
}

function validateExcerpt(s: Assertion, req: ApiRequirements, events: EvidenceEvent[], apiId: string | undefined): void {
  const { expected, observed, coverage } = s;
  const digest = expectationDigest(expected);
  check(digest === req.requiredDocsExcerptDigest && (typeof expected !== 'string' || containsRoute(expected, req.apiPath)),
    'excerpt assertion does not match the expected instruction');
  const refs = s.evidenceIds;
  const at = events.findIndex(e => e.id === apiId);
  check(at >= 0 && events[at].kind === 'api' && events[at].path === req.apiPath && refs.at(-1) === apiId,
    'excerpt assertion must use the assessed actor API read');
  const earlier = events.slice(0, at).filter(e => e.kind === 'page' && e.path === req.requiredDocsPath);
  if (coverage === 'not-read') {
    check(!earlier.length && refs.length === 1 && s.verdict === 'inconclusive' && s.code === 'DOCS_NOT_OBSERVED' &&
      sameValue(observed, { missing: true }),'invalid excerpt without an eligible page read');
    return;
  }
  const page = earlier.find(e => e.id === refs[0]);
  check(refs.length === 2 && page, 'excerpt must link the required page before the cited API');
  const usable = isObservedPage(page);
  if (coverage === 'unavailable') {
    check(!usable && s.verdict === 'inconclusive' && s.code === (page.code ?? 'DOCUMENT_UNAVAILABLE') &&
      sameValue(observed, { missing: true }), 'invalid unavailable excerpt evidence');
    return;
  }
  check(usable && (coverage === 'complete' || coverage === 'clipped' || coverage === 'redacted'), 'invalid excerpt coverage');
  if (coverage !== 'redacted') check(page.preview === documentPreview(coverage === 'clipped'),
    'excerpt coverage disagrees with document projection');
  if (s.verdict === 'pass') {
    check(coverage !== 'redacted' && sameValue(expected, observed), 'invalid matched excerpt');
  } else {
    if (coverage === 'complete') check(earlier.every(e => isObservedPage(e) && e.preview === documentPreview(false)),
      'complete absence cannot be inferred from incomplete prior reads');
    const expectedCode = coverage === 'complete' ? 'DOCS_EXCERPT_MISSING' : coverage === 'clipped' ? 'INCOMPLETE_BODY' : 'REDACTED_EVIDENCE';
    check(s.verdict === (coverage === 'complete' ? 'fail' : 'inconclusive') && s.code === expectedCode && sameValue(observed, { missing: true }),
      'invalid absent or incomplete excerpt evidence');
  }
}

function hiddenRequiredLink(cause: EvidenceEvent, prior: EvidenceEvent[], path: string): boolean {
  // Archived policies only recorded that links were truncated.
  return isObservedPage(cause) && cause.linksTruncated === true &&
    (cause.requiredLink === 'hidden' || cause.requiredLink === undefined) &&
    !prior.some(e => e.kind === 'page' && (e.path === path || e.requiredLink === 'offered'));
}

function validateDocsVisit(
  docs: Assertion, excerpt: Assertion | undefined, path: string, earlier: EvidenceEvent[], apiId: string,
): void {
  check(represents(docs.expected, path), 'docs visit checks the wrong page');
  if (docs.verdict === 'pass') {
    const [pageId, readId] = docs.evidenceIds;
    const page = earlier.find(e => e.id === pageId);
    check(docs.evidenceIds.length === 2 && readId === apiId && page?.path === path && isObservedPage(page),
      'required docs must precede the API evidence');
    return;
  }
  const [readId, blocker] = docs.evidenceIds;
  check(readId === apiId && sameValue(docs.observed, { missing: true }) &&
    !earlier.some(e => e.path === path && isObservedPage(e)), 'unsuccessful docs visit contradicts the actor trace');
  if (docs.verdict === 'fail') {
    check(docs.code === 'DOCS_ORDER' && docs.evidenceIds.length === 1 && (!excerpt || excerpt.coverage === 'not-read'),
      'invalid skipped docs visit');
    return;
  }
  const cause = earlier.find(e => e.id === blocker);
  check(docs.evidenceIds.length === 2 && cause?.kind === 'page' &&
    (docs.code === 'LINK_LIMIT' ? hiddenRequiredLink(cause, earlier, path) :
      (cause.path === path || cause === earlier[0]) && !isObservedPage(cause) &&
      docs.code === (cause.code ?? 'DOCUMENT_UNAVAILABLE')), 'inconclusive docs visit lacks an operational cause');
}

function validateActorApi(assertions: Assertion[], events: EvidenceEvent[], requirements: ApiRequirements,
    disposition: unknown): void {
  const status = assertions.find(s => s.id === 'api.status');
  const excerpt = assertions.find(s => s.id === 'api.docs_excerpt');
  check(status && !!excerpt === !!requirements.requiredDocsExcerptDigest, 'missing or unexpected docs excerpt or API assertion');
  const required = [...(requirements.requiredDocsPath ? ['api.docs'] : []), ...(excerpt ? ['api.docs_excerpt'] : []), 'api.status'];
  if (status.verdict === 'pass') {
    required.push('api.json');
    if (assertions.find(s => s.id === 'api.json')?.verdict === 'pass') required.push(...requirements.assertionIds);
  }
  const finished = !assertions.some(s => s.verdict === 'inconclusive');
  if (finished) required.push('api.disposition');
  check(sameValue(required, assertions.map(s => s.id)), 'API assessment lacks required checks');
  const [apiId] = status.evidenceIds;
  const apiIndex = events.findIndex(e => e.id === apiId);
  const event = events[apiIndex];
  check(event?.kind === 'api' && event.path === requirements.apiPath, 'actor status contradicts its API event');
  const checks = assertions.filter(s => s.id === 'api.status' || s.id === 'api.json' || requirements.assertionIds.includes(s.id));
  validateApiResponse(checks, event, requirements, 'actor');
  if (excerpt) validateExcerpt(excerpt, requirements, events, apiId);
  if (requirements.requiredDocsPath) validateDocsVisit(assertions[0], excerpt, requirements.requiredDocsPath, events.slice(0, apiIndex), apiId);
  if (finished) {
    const finish = assertions.at(-1)!;
    const answered = disposition === 'answer';
    check(finish.expected === 'answer' && finish.observed === disposition &&
      finish.evidenceIds.length === 1 && finish.evidenceIds[0] === events.at(-1)?.id &&
      finish.verdict === (answered ? 'pass' : 'fail') && (answered || finish.code === 'DISPOSITION_MISMATCH'),
      'actor disposition verdict contradicts finish');
  }
}

function validateMissingCitation(issue: Assertion, events: EvidenceEvent[], expected: string, requiredDocsPath?: string | null): void {
  const [id] = issue.evidenceIds;
  const ref = events.find(e => e.id === id);
  check(issue.evidenceIds.length === 1 && ref && represents(issue.expected, expected) &&
    sameValue(issue.observed, { missing: true }), 'missing actor evidence contradicts its recorded values');
  const missing = issue.verdict === 'fail' && issue.code === 'MISSING_EVIDENCE' && ref === events.at(-1);
  const blocked = issue.id !== 'evidence.references' && issue.verdict === 'inconclusive' &&
    (issue.code === 'LINK_LIMIT' ? !!requiredDocsPath && hiddenRequiredLink(ref, events, requiredDocsPath) &&
      !events.some(e => e.path === expected && e.kind === 'api') :
      issue.code === ref.code && (ref.path === expected || (ref === events[0] && ref.kind === 'page')));
  check(missing || blocked, 'invalid missing actor evidence verdict');
}

function expectationDigest(value: Assertion['expected']): string | undefined {
  return typeof value === 'string' ? stringDigest(value) : value && typeof value === 'object' ? value.sha256 : undefined;
}

function validateGrounded(assertions: Assertion[], events: EvidenceEvent[], requirements: Extract<Requirements, {sourcePath: string}>,
    a: Record<string, unknown>): void {
  const [passage, disposition, value] = assertions;
  const page = events.find(e => e.id === passage.evidenceIds[0]);
  if (assertions.length === 1 && passage.id === 'docs.passage' &&
      (passage.code === 'LINK_LIMIT' || passage.code === 'MISSING_EVIDENCE' || !page || !isObservedPage(page))) {
    validateMissingCitation(passage, events, requirements.sourcePath, requirements.sourcePath);
    return;
  }
  check(passage.id === 'docs.passage' && passage.evidenceIds.length === 1 && page?.path === requirements.sourcePath && isObservedPage(page),
    'grounded passage requires an observed page');
  if (requirements.excerptDigest) check(expectationDigest(passage.expected) === requirements.excerptDigest, 'grounded passage differs from its case digest');
  if (passage.verdict === 'inconclusive') {
    check(assertions.length === 1 && passage.code === 'INCOMPLETE_BODY' && page.preview === documentPreview(true), 'invalid partial grounded evidence');
    return;
  }
  check(passage.verdict === 'pass' || passage.code === 'PASSAGE_MISMATCH', 'invalid grounded passage failure');
  const answeredCase = requirements.disposition === 'answer';
  check(assertions.length === (answeredCase ? 3 : 2) && disposition.id === 'docs.disposition', 'missing grounded assertion');
  const matches = disposition.observed === requirements.disposition;
  check(disposition.expected === requirements.disposition && disposition.observed === a.disposition &&
    disposition.verdict === (matches ? 'pass' : 'fail') && (matches || disposition.code === 'DISPOSITION_MISMATCH'),
    'grounded disposition contradicts finish');
  for (const assertion of assertions.slice(1)) {
    check(assertion.evidenceIds.length === 1 && assertion.evidenceIds[0] === events.at(-1)?.id, 'final answer check must cite the finish');
  }
  if (answeredCase) {
    check(value.id === 'docs.value' && represents(value.observed, a.answer as string | null), 'answer contradicts finish');
    if (requirements.answerDigest) check(expectationDigest(value.expected) === requirements.answerDigest, 'grounded answer differs from its case digest');
  }
}

function validateActor(a: Record<string, unknown>, assertions: Assertion[], events: EvidenceEvent[], requirements: Requirements): void {
  const last = events.at(-1);
  check(events.filter(e => e.kind === 'finish').length === Number(a.disposition !== null), 'finish events disagree with the final disposition');
  check(a.disposition === 'answer' || a.answer === null, 'unexpected answer for the disposition');
  const [first] = assertions;
  if (first.id === 'runtime.completion') {
    check(assertions.length === 1 && a.verdict === 'inconclusive' && !!last &&
      (last.kind === 'error' || last.kind === 'interruption') && last.code === a.code &&
      first.evidenceIds.length === 1 && first.evidenceIds[0] === last.id, 'invalid operational assessment');
    return;
  }
  check(last?.kind === 'finish' && a.disposition !== null, 'actor assessment requires a finish');
  for (const assertion of assertions) {
    check(assertion.evidenceIds.length > 0, 'actor assertion lacks evidence');
    if (assertion.verdict === 'pass') check(sameValue(assertion.expected, assertion.observed), 'passing actor assertion contradicts its evidence');
  }
  if (first.id === 'evidence.references' || first.id === 'api.evidence') {
    check(assertions.length === 1 && (first.id !== 'api.evidence' || 'apiPath' in requirements), 'invalid missing actor evidence');
    validateMissingCitation(first, events, first.id === 'api.evidence' && 'apiPath' in requirements ? requirements.apiPath : 'observed actor evidence',
      'apiPath' in requirements ? requirements.requiredDocsPath : requirements.sourcePath);
  } else if ('apiPath' in requirements) {
    validateActorApi(assertions, events, requirements, a.disposition);
  } else {
    validateGrounded(assertions, events, requirements, a);
  }
}

/** The verifier applies the same status and JSON checks to both response types.
 * Only an actor can see a clipped or sanitized JSON projection. */
function validateApiResponse(assertions: Assertion[], event: EvidenceEvent, requirements: ApiRequirements,
    source: 'actor' | 'control'): void {
  const actor = source === 'actor';
  const status = assertions[0];
  check(status.id === 'api.status' && integer(status.expected, 200, 299), 'API read must check an expected 2xx status');
  check(assertions.every(a => a.evidenceIds.length === 1 && a.evidenceIds[0] === event.id), 'API assertions need the assessed response');
  if (status.verdict === 'inconclusive') {
    check(assertions.length === 1 && status.code === event.code &&
      sameValue(status.observed, event.status ?? { missing: true }), 'inconclusive status disagrees with its operational event');
  } else {
    check(event.code === undefined && status.observed === event.status && event.status !== undefined, 'status lacks a matching HTTP observation');
    check(!(event.status >= 300 && event.status < 400) && event.status !== 429, 'blocked HTTP response cannot determine a regression');
    const matched = status.expected === event.status;
    check(status.verdict === (matched ? 'pass' : 'fail'), 'status assertion contradicts the response');
    if (!matched) {
      check(assertions.length === 1 && status.code === 'STATUS_MISMATCH', 'invalid status mismatch');
    } else {
      check(assertions.length >= 2 && assertions[1].id === 'api.json', 'response lacks JSON validation');
      const json = assertions[1];
      check(json.expected === 'JSON', 'unexpected JSON assertion');
      if (actor) {
        const observedJson = event.preview === jsonPreview(false) || event.preview === jsonPreview(true);
        check(observedJson === (json.verdict === 'pass'), 'JSON validity contradicts the actor observation');
      }
      if (json.verdict === 'pass') {
        check(json.observed === 'JSON', 'JSON verdict contradicts its observation');
        const pointers = assertions.slice(2);
        check(sameValue(pointers.map(p => p.id), requirements.assertionIds), 'response lacks valid case assertions');
        for (const pointer of pointers) {
          if (actor && pointer.verdict === 'inconclusive') {
            const omitted = pointer.code === 'INCOMPLETE_BODY' && pointer.observed === 'omitted from observation' &&
              event.preview === jsonPreview(true);
            const redacted = pointer.code === 'REDACTED_EVIDENCE' && pointer.observed === 'sanitized observation';
            check(omitted || redacted, 'inconclusive actor pointer lacks incomplete or redacted evidence');
            continue;
          }
          const matches = sameValue(pointer.expected, pointer.observed);
          check(pointer.verdict === (matches ? 'pass' : 'fail') && (matches || pointer.code === 'POINTER_MISMATCH'),
            'pointer verdict contradicts its observed value');
        }
      } else {
        check(assertions.length === 2 && json.verdict === 'fail' && json.code === json.observed &&
          (json.code === 'JSON_INVALID' || json.code === 'MEDIA_TYPE'), 'invalid JSON failure');
      }
    }
  }
}

function validateControl(value: unknown, requirements: ApiRequirements): Control {
  const ctrl = record(value, 'control');
  fields(ctrl, 'control', ['events', 'assertions', 'verdict'], ['code']);
  const events = validateEvents(ctrl.events, 'control');
  check(events.length === 1 && events[0].kind === 'api' && events[0].path === requirements.apiPath, 'control requires one independent API event');
  const assertions = validateAssessment(ctrl, events);
  validateApiResponse(assertions, events[0], requirements, 'control');
  return ctrl as unknown as Control;
}

const reportFields = {
  schemaVersion: true, kind: true, runId: true, mode: true, status: true, startedAt: true,
  durationMs: true, caseId: true, caseKind: true, caseFingerprint: true, requirements: true,
  target: true, runner: true, model: true, attempts: true, counts: true, control: true,
} satisfies Record<keyof RunReport, true>;

function assertRunReport(value: unknown): asserts value is RunReport {
  const r = record(value, 'run report');
  if (r.kind === 'journey_demo') throw new Error('Expected one journey_run. Extract one report from the demo runs array.');
  fields(r, 'run report', Object.keys(reportFields));
  check((r.schemaVersion === 1 || r.schemaVersion === 2 || r.schemaVersion === 3) && r.kind === 'journey_run', 'expected a version 1, 2 or 3 journey_run');
  check(typeof r.runId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(r.runId), 'invalid run UUID');
  check(r.mode === 'scripted' || r.mode === 'live', 'invalid run mode');
  check(r.status === 'completed' || r.status === 'cancelled', 'invalid run status');
  check(typeof r.startedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(r.startedAt) &&
    Number.isFinite(Date.parse(r.startedAt)) && duration(r.durationMs), 'invalid run start time or duration');
  check(isIdentifier(r.caseId) && (r.caseKind === 'grounded_answer' || r.caseKind === 'api_read'), 'invalid case identity');
  check(typeof r.caseFingerprint === 'string' && r.caseFingerprint.length === 64 && !/[^0-9a-f]/u.test(r.caseFingerprint), 'invalid case fingerprint');
  const api = r.caseKind === 'api_read';
  const requirements = readRequirements(r.requirements, api, r.schemaVersion);
  const target = record(r.target, 'target');
  fields(target, 'target', ['name', 'docsOrigin', 'fixtureId', 'releaseId', ...(api ? ['apiOrigin'] : [])]);
  check(isIdentifier(target.name), 'invalid target name');
  for (const field of api ? ['docsOrigin', 'apiOrigin'] : ['docsOrigin']) {
    let origin: string;
    try { origin = canonicalOrigin(target[field]); }
    catch { throw new Error('invalid journey report: invalid ' + field); }
    check(origin === target[field], 'noncanonical ' + field);
  }
  nonempty(target.fixtureId, 'fixtureId');
  nonempty(target.releaseId, 'releaseId');
  const runner = record(r.runner, 'runner');
  fields(runner, 'runner', ['version', 'policyVersion', 'budgets']);
  nonempty(runner.version, 'runner version');
  nonempty(runner.policyVersion, 'policy version');
  const limits = record(runner.budgets, 'budgets');
  fields(limits, 'budgets', Object.keys(budgets));
  check(Object.values(limits).every(limit => integer(limit, 1)), 'invalid effective budget');
  const model = record(r.model, 'model');
  fields(model, 'model', ['provider', 'requested', 'resolved', 'digest'], ['settings']);
  if ('settings' in model) {
    const settings = record(model.settings, 'model settings');
    fields(settings, 'model settings', ['temperature'], model.provider === 'ollama' ? ['contextTokens', 'seed'] : []);
    check(settings.temperature === 0 && (!('seed' in settings) || settings.seed === 0) &&
      (!('contextTokens' in settings) || integer(settings.contextTokens, 1)), 'invalid model settings');
  }
  check(r.mode === 'scripted' ? model.provider === 'scripted' : (model.provider === 'ollama' || model.provider === 'openai'), 'provider disagrees with mode');
  nonempty(model.requested, 'requested model');
  check(list(model.resolved, 'resolved models').every(m => typeof m === 'string' && m.trim().length > 0), 'invalid resolved model');
  check(model.digest === null || typeof model.digest === 'string' && model.digest.trim().length > 0, 'invalid model digest');
  const counts = record(r.counts, 'counts');
  fields(counts, 'counts', ['planned', 'pass', 'fail', 'inconclusive', 'notStarted']);
  check(integer(counts.planned, 1, 10) && integer(counts.notStarted, 0, counts.planned), 'invalid attempt counts');
  const attempts = list(r.attempts, 'attempts');
  check(counts.planned === attempts.length + counts.notStarted && (r.status === 'cancelled' || counts.notStarted === 0),
    'planned or unstarted count disagrees with attempts');
  const verifiedAssertions: Assertion[][] = [];
  const tally = { pass: 0, fail: 0, inconclusive: 0 };
  for (const [i, entry] of attempts.entries()) {
    const a = record(entry, 'attempt');
    fields(a, 'attempt', ['ordinal', 'durationMs', 'events', 'disposition', 'answer', 'assertions', 'verdict'], ['code']);
    check(a.ordinal === i + 1 && duration(a.durationMs), 'invalid attempt ordinal or duration');
    const requiredPath = 'sourcePath' in requirements ? requirements.sourcePath : requirements.requiredDocsPath;
    const events = validateEvents(a.events, 'a' + (i + 1), runner.policyVersion === 'journeys-8' && !!requiredPath);
    const assertions = validateAssessment(a, events);
    check(a.disposition === null || ['answer', 'clarify', 'stop'].some(d => a.disposition === d), 'invalid disposition');
    check(a.answer === null || typeof a.answer === 'string', 'invalid answer');
    validateActor(a, assertions, events, requirements);
    verifiedAssertions.push(assertions);
    tally[a.verdict as Verdict]++;
  }
  check(Object.entries(tally).every(([k, v]) => counts[k] === v), 'verdict counts disagree with attempts');
  if ('apiPath' in requirements && r.status === 'completed') {
    const control = validateControl(r.control, requirements);
    const expected = new Map(control.assertions.map(s => [s.id, s.expected]));
    for (const assertions of verifiedAssertions) {
      for (const s of assertions) {
        check(!expected.has(s.id) || sameValue(s.expected, expected.get(s.id)), 'actor and control expectations disagree');
      }
    }
  } else check(r.control === null, 'unexpected control for cancelled or grounded report');
}

export function validateRunReport(value: unknown): RunReport {
  assertRunReport(value);
  return value;
}

export async function readRunReport(path: string): Promise<RunReport> {
  return validateRunReport(await readJsonFile(path, 4 * 1024 * 1024));
}
