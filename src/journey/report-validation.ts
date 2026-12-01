import { canonicalJson, fields, isIdentifier, isScalar, nonempty, readJsonFile, record, stringDigest } from './case.js';
import { budgets, type Assertion, type Control, type EvidenceEvent, type RunReport, type Verdict } from './contracts.js';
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
  return typeof value === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(value) && !/\s/u.test(value);
}
function reasonConsistent(obj: Record<string, unknown>): boolean {
  return obj.verdict === 'pass' ? obj.code === undefined : code(obj.code);
}
function list(value: unknown, name: string): unknown[] {
  check(Array.isArray(value), name + ' must be an array');
  return value;
}

function validateEvents(value: unknown, prefix: string): EvidenceEvent[] {
  let lastTime = 0;
  const types = ['page', 'api', 'finish', 'denied', 'interruption', 'error'];
  return list(value, 'events').map((entry, index) => {
    const event = record(entry, 'event');
    fields(event, 'event', ['id', 'kind', 'atMs'], ['path', 'status', 'code', 'preview']);
    check(event.id === prefix + '-e' + (index + 1), 'incorrect event ID or order');
    check(typeof event.kind === 'string' && types.includes(event.kind), 'unknown event kind');
    check(duration(event.atMs) && event.atMs >= lastTime, 'event time is out of sequence');
    lastTime = event.atMs;
    if (event.kind === 'api' || event.kind === 'page') check(isCanonicalPath(event.path), 'missing or noncanonical request path');
    if ('path' in event) check(isCanonicalPath(event.path), 'noncanonical event path');
    if ('status' in event) check(integer(event.status, 100, 599) && ['api', 'page'].includes(event.kind), 'invalid HTTP status');
    if ('code' in event) check(code(event.code), 'invalid event code');
    if ('preview' in event) check(typeof event.preview === 'string', 'invalid event preview');
    return event as unknown as EvidenceEvent;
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
    fields(assertion, 'assertion', ['id', 'verdict', 'expected', 'observed', 'evidenceIds'], ['code']);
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
  const decisive = assertions.find(a => a.verdict === 'fail') ?? assertions.find(a => a.verdict === 'inconclusive');
  check(obj.verdict === (decisive?.verdict ?? 'pass') && obj.code === decisive?.code, 'assessment contradicts its assertions');
  return assertions;
}

type Requirements = RunReport['requirements'];
type ApiRequirements = Extract<Requirements, { apiPath: string }>;
function readRequirements(value: unknown, api: boolean): Requirements {
  const req = record(value, 'requirements');
  if (!api) {
    fields(req, 'grounded requirements', ['sourcePath', 'disposition']);
    check(isCanonicalPath(req.sourcePath) && (req.disposition === 'answer' || req.disposition === 'clarify' || req.disposition === 'stop'), 'invalid grounded requirements');
    return { sourcePath: req.sourcePath, disposition: req.disposition };
  }
  fields(req, 'API requirements', ['apiPath', 'requiredDocsPath', 'assertionIds']);
  const ids = list(req.assertionIds, 'assertion IDs');
  check(isCanonicalPath(req.apiPath) && (req.requiredDocsPath === null || isCanonicalPath(req.requiredDocsPath)) &&
    ids.length >= 1 && ids.length <= 10 && ids.every(isIdentifier) && new Set(ids).size === ids.length, 'invalid API requirements');
  return { apiPath: req.apiPath, requiredDocsPath: req.requiredDocsPath, assertionIds: ids };
}

function validateActor(a: Record<string, unknown>, assertions: Assertion[], events: EvidenceEvent[], requirements: Requirements): void {
  const api = 'apiPath' in requirements;
  const order = new Map(events.map((event, i) => [event.id, i]));
  const last = events.at(-1);
  const finishes = events.filter(e => e.kind === 'finish');
  check(finishes.length === Number(a.disposition !== null), 'finish events disagree with the final disposition');
  check(a.disposition === 'answer' || a.answer === null, 'unexpected answer for the disposition');
  if (assertions[0].id === 'runtime.completion') {
    check(assertions.length === 1 && a.verdict === 'inconclusive' && !!last &&
      (last.kind === 'error' || last.kind === 'interruption') && last.code === a.code &&
      assertions[0].evidenceIds.length === 1 && assertions[0].evidenceIds[0] === last.id, 'invalid operational assessment');
    return;
  }
  check(last?.kind === 'finish' && a.disposition !== null, 'actor assessment requires a finish');
  const status = assertions.find(s => s.id === 'api.status');
  const builtins = api ? ['api.status', 'api.json', 'api.evidence', 'api.disposition', 'api.docs', ...requirements.assertionIds] :
    ['docs.value', 'docs.passage', 'docs.disposition'];
  check(assertions.every(s => s.id === 'evidence.references' || builtins.includes(s.id)), 'unexpected actor check');
  for (const assertion of assertions) {
    const refs = assertion.evidenceIds.map(id => events[order.get(id)!]);
    check(refs.length > 0, 'actor assertion lacks evidence');
    if (assertion.id === 'api.disposition' || assertion.id === 'docs.disposition' || assertion.id === 'docs.value') {
      check(refs.length === 1 && refs[0].id === last.id, 'final answer check must cite the finish');
      if (assertion.id.endsWith('disposition')) check(assertion.observed === a.disposition, 'disposition contradicts finish');
      if (assertion.id === 'docs.value') check(represents(assertion.observed, a.answer as string | null), 'answer contradicts finish');
    }
    if (assertion.id === 'api.docs' && assertion.verdict === 'pass') {
      check(refs.length === 2 && refs[0].kind === 'page' && refs[1].kind === 'api' &&
        !refs[0].code && refs[0].status !== undefined && refs[0].status >= 200 && refs[0].status < 300 &&
        api && refs[0].path === requirements.requiredDocsPath && refs[1].path === requirements.apiPath &&
        refs[1].id === status?.evidenceIds[0] && represents(assertion.expected, refs[0].path!) && order.get(refs[0].id)! < order.get(refs[1].id)!, 'required docs must precede the API evidence');
    }
    if (assertion.id === 'api.status') {
      check(api && refs.length === 1 && refs[0].kind === 'api' && refs[0].path === requirements.apiPath &&
        integer(assertion.expected, 200, 299) && sameValue(assertion.observed, refs[0].status ?? { missing: true }) &&
        (refs[0].code ? assertion.verdict === 'inconclusive' && assertion.code === refs[0].code : assertion.verdict !== 'inconclusive'),
        'actor status contradicts its API event');
    }
    if (assertion.id === 'api.json' || isIdentifier(assertion.id)) {
      check(status && refs.length === 1 && refs[0].id === status.evidenceIds[0], 'actor API checks must use a single observed response');
    }
    if (assertion.id === 'docs.passage' && assertion.verdict === 'pass') {
      check(!api && refs.length === 1 && refs[0].kind === 'page' && refs[0].path === requirements.sourcePath && !refs[0].code &&
        refs[0].status !== undefined && refs[0].status >= 200 && refs[0].status < 300, 'grounded passage requires an observed page');
    }
    if (assertion.verdict === 'pass') check(sameValue(assertion.expected, assertion.observed), 'passing actor assertion contradicts its evidence');
  }
  if (a.verdict === 'pass') {
    if (api) {
      const required = [...(requirements.requiredDocsPath ? ['api.docs'] : []),
        'api.status', 'api.json', ...requirements.assertionIds, 'api.disposition'];
      check(a.disposition === 'answer' && sameValue(required, assertions.map(check => check.id)), 'passing API actor lacks a required check');
    } else {
      const required = ['docs.passage', 'docs.disposition', ...(requirements.disposition === 'answer' ? ['docs.value'] : [])];
      check(a.disposition === requirements.disposition && sameValue(required, assertions.map(check => check.id)), 'passing grounded actor lacks a required check');
    }
  }
}

function validateControl(value: unknown, requirements: ApiRequirements): Control {
  const ctrl = record(value, 'control');
  fields(ctrl, 'control', ['events', 'assertions', 'verdict'], ['code']);
  const events = validateEvents(ctrl.events, 'control');
  check(events.length === 1 && events[0].kind === 'api' && events[0].path === requirements.apiPath, 'control requires one independent API event');
  const assertions = validateAssessment(ctrl, events);
  const event = events[0];
  const status = assertions[0];
  check(status.id === 'api.status' && integer(status.expected, 200, 299), 'control must check an expected 2xx status');
  check(assertions.every(a => a.evidenceIds.length === 1 && a.evidenceIds[0] === event.id), 'control assertions need direct API evidence');
  if (status.verdict === 'inconclusive') {
    check(assertions.length === 1 && status.code === event.code &&
      sameValue(status.observed, event.status ?? { missing: true }), 'inconclusive status disagrees with its operational event');
  } else {
    check(event.code === undefined && status.observed === event.status && event.status !== undefined, 'control status lacks a matching HTTP observation');
    check(!(event.status >= 300 && event.status < 400) && event.status !== 429, 'blocked HTTP response cannot determine a regression');
    const matched = status.expected === event.status;
    check(status.verdict === (matched ? 'pass' : 'fail'), 'status assertion contradicts the response');
    if (!matched) {
      check(assertions.length === 1 && status.code === 'STATUS_MISMATCH', 'invalid status mismatch');
    } else {
      check(assertions.length >= 2 && assertions[1].id === 'api.json', 'control lacks JSON validation');
      const json = assertions[1];
      check(json.expected === 'JSON', 'unexpected JSON assertion');
      if (json.verdict === 'pass') {
        check(json.observed === 'JSON', 'JSON verdict contradicts its observation');
        const pointers = assertions.slice(2);
        check(sameValue(pointers.map(p => p.id), requirements.assertionIds), 'control lacks valid case assertions');
        for (const pointer of pointers) {
          const matches = sameValue(pointer.expected, pointer.observed);
          check(pointer.verdict === (matches ? 'pass' : 'fail') && (matches || pointer.code === 'POINTER_MISMATCH'),
            'control pointer verdict contradicts its observed value');
        }
      } else {
        check(assertions.length === 2 && json.verdict === 'fail' && json.code === json.observed &&
          (json.code === 'JSON_INVALID' || json.code === 'MEDIA_TYPE'), 'invalid JSON failure');
      }
    }
  }
  return ctrl as unknown as Control;
}

export function validateRunReport(value: unknown): RunReport {
  const r = record(value, 'run report');
  fields(r, 'run report', ['schemaVersion', 'kind', 'runId', 'mode', 'status', 'startedAt', 'durationMs',
    'caseId', 'caseKind', 'caseFingerprint', 'requirements', 'target', 'runner', 'model', 'attempts', 'counts', 'control']);
  check(r.schemaVersion === 1 && r.kind === 'journey_run', 'expected a version 1 journey_run');
  check(typeof r.runId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(r.runId), 'invalid run UUID');
  check(r.mode === 'scripted' || r.mode === 'live', 'invalid run mode');
  check(r.status === 'completed' || r.status === 'cancelled', 'invalid run status');
  check(typeof r.startedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(r.startedAt) &&
    Number.isFinite(Date.parse(r.startedAt)) && duration(r.durationMs), 'invalid run start time or duration');
  check(isIdentifier(r.caseId) && (r.caseKind === 'grounded_answer' || r.caseKind === 'api_read'), 'invalid case identity');
  check(typeof r.caseFingerprint === 'string' && r.caseFingerprint.length === 64 && !/[^0-9a-f]/u.test(r.caseFingerprint), 'invalid case fingerprint');
  const api = r.caseKind === 'api_read';
  const requirements = readRequirements(r.requirements, api);
  const target = record(r.target, 'target');
  fields(target, 'target', ['name', 'docsOrigin', 'fixtureId', 'releaseId', ...(api ? ['apiOrigin'] : [])]);
  check(isIdentifier(target.name), 'invalid target name');
  check(canonicalOrigin(target.docsOrigin) === target.docsOrigin, 'noncanonical docs origin');
  if (api) check(canonicalOrigin(target.apiOrigin) === target.apiOrigin, 'noncanonical API origin');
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
  fields(model, 'model', ['provider', 'requested', 'resolved', 'digest']);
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
  const tally = { pass: 0, fail: 0, inconclusive: 0 };
  for (const [i, entry] of attempts.entries()) {
    const a = record(entry, 'attempt');
    fields(a, 'attempt', ['ordinal', 'durationMs', 'events', 'disposition', 'answer', 'assertions', 'verdict'], ['code']);
    check(a.ordinal === i + 1 && duration(a.durationMs), 'invalid attempt ordinal or duration');
    const events = validateEvents(a.events, 'a' + (i + 1));
    const assertions = validateAssessment(a, events);
    check(a.disposition === null || ['answer', 'clarify', 'stop'].some(d => a.disposition === d), 'invalid disposition');
    check(a.answer === null || typeof a.answer === 'string', 'invalid answer');
    validateActor(a, assertions, events, requirements);
    tally[a.verdict as Verdict]++;
  }
  check(Object.entries(tally).every(([k, v]) => counts[k] === v), 'verdict counts disagree with attempts');
  if ('apiPath' in requirements && r.status === 'completed') {
    const control = validateControl(r.control, requirements);
    const expected = new Map(control.assertions.map(s => [s.id, s.expected]));
    for (const attempt of (r as unknown as RunReport).attempts) {
      for (const s of attempt.assertions) {
        check(!expected.has(s.id) || sameValue(s.expected, expected.get(s.id)), 'actor and control expectations disagree');
      }
    }
  } else check(r.control === null, 'unexpected control for cancelled or grounded report');
  return r as unknown as RunReport;
}

export async function readRunReport(path: string): Promise<RunReport> {
  return validateRunReport(await readJsonFile(path, 4 * 1024 * 1024));
}
