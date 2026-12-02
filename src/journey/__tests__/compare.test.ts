import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { caseFingerprint, stringDigest } from '../case.js';
import { compareRuns } from '../compare.js';
import type { RunReport } from '../contracts.js';
import { caseTemplate, fixtureBackend, fixtureTransport, runFixture } from '../demo.js';
import { runJourney } from '../runner.js';
import { readRunReport, validateRunReport } from '../report-validation.js';

let apiPass: RunReport;
let apiFail: RunReport;
let apiIncomplete: RunReport;
let grounded: RunReport;
beforeAll(async () => {
  [apiPass, apiFail, grounded] = await Promise.all([
    runFixture('api_read', 'working'), runFixture('api_read', 'broken'), runFixture('grounded_answer', 'working'),
  ]);
  const c = caseTemplate('api_read');
  apiIncomplete = await runJourney(c, { target: 'baseline', mode: 'scripted', repeat: 1, backend: fixtureBackend(),
    transport: n => n === 1 ? async () => ({ status: 429, mediaType: '', body: new Uint8Array() }) : fixtureTransport('api_read', 'working') });
});
describe('matched offline comparisons', () => {
  it('gates the direct API transition and links the exact before and after observations', () => {
    const trap = vi.spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('unexpected network call'); });
    try {
      const { report, exitCode } = compareRuns(apiPass, apiFail, true);
      expect(exitCode).toBe(1);
      expect(report.controlChange).toBe('regression');
      const failed = report.candidate.control!.assertions.find(a => a.verdict === 'fail')!;
      expect(failed.id).toBe('items-array');
      expect(report.candidate.control!.events).toContainEqual(expect.objectContaining({ id: failed.evidenceIds[0], path: '/v1/items', status: 200 }));
      expect(compareRuns(apiPass, apiFail).exitCode).toBe(0);
      expect(compareRuns(apiFail, apiPass, true)).toMatchObject({ exitCode: 0, report: { controlChange: 'recovery' } });
      expect(compareRuns(apiFail, apiFail, true)).toMatchObject({ exitCode: 0, report: { controlChange: 'unchanged' } });
      expect(trap).not.toHaveBeenCalled();
    } finally { trap.mockRestore(); }
  });
  it('flags a new control regression when another assertion already failed', async () => {
    const c = caseTemplate('api_read');
    const failing = await runJourney(c, { mode: 'scripted', target: 'baseline', repeat: 1, backend: fixtureBackend(),
      transport: () => async (url, signal) => url.pathname === '/v1/items' ?
        { status: 200, body: Buffer.from('{"items":[]}'), mediaType: 'application/json' } :
        fixtureTransport(c.kind, 'working')(url, signal) });
    expect(compareRuns(failing, apiFail, true)).toMatchObject({ exitCode: 1, report: { controlChange: 'regression' } });
    expect(compareRuns(apiFail, failing, true)).toMatchObject({ exitCode: 0, report: { controlChange: 'changed-failure' } });
  });
  it('rejects a v1 actor response whose pointer verdict contradicts its observation', () => {
    const r = structuredClone(apiFail);
    r.schemaVersion = 1;
    if ('requiredDocsExcerptDigest' in r.requirements) delete r.requirements.requiredDocsExcerptDigest;
    r.attempts[0].assertions = r.attempts[0].assertions.filter(a => a.id !== 'api.docs_excerpt');
    const pointer = r.attempts[0].assertions.find(a => a.id === 'items-array')!;
    pointer.observed = pointer.expected;
    expect(() => validateRunReport(r)).toThrow('pointer verdict');
  });
  it('requires matching passage and answer digests for grounded reports', () => {
    for (const id of ['docs.passage', 'docs.value']) {
      const report = structuredClone(grounded);
      const assertion = report.attempts[0].assertions.find(a => a.id === id)!;
      assertion.observed = assertion.expected = 'Another value';
      if (id === 'docs.value') report.attempts[0].answer = 'Another value';
      expect(() => validateRunReport(report)).toThrow('digest');
    }
  });
  it('reports behavioral decline separately from an independent passing control', () => {
    const candidate = { ...apiFail, control: apiPass.control };
    const { report, exitCode } = compareRuns(apiPass, candidate, true);
    expect(report.passRateDeltaPercentagePoints).toBe(-100);
    expect(report.controlChange).toBe('unchanged');
    expect(exitCode).toBe(0);
  });
  it('permits matched controls when actors cannot finish', async () => {
    const backend = fixtureBackend();
    backend.decide = async () => { throw new Error('unavailable'); };
    const c = caseTemplate('api_read');
    const candidate = await runJourney(c, { target: 'baseline', mode: 'scripted', repeat: 1, backend, transport: () => fixtureTransport('api_read', 'broken') });
    expect(candidate.counts.inconclusive).toBe(1);
    expect(compareRuns(apiPass, candidate, true)).toMatchObject({ exitCode: 1, report: { controlChange: 'regression' } });
  });
  it('withholds a gate for inconclusive or absent controls', () => {
    expect(compareRuns(apiPass, apiIncomplete, true).exitCode).toBe(2);
    expect(compareRuns(apiPass, apiIncomplete).report.controlChange).toBe('unavailable');
    expect(compareRuns(grounded, grounded, true).exitCode).toBe(2);
    expect(compareRuns(grounded, grounded).exitCode).toBe(0);
  });
  it('reports raw counts without a percentage-point delta for unequal repeats', async () => {
    const candidate = await runJourney(caseTemplate('api_read'), {
      target: 'candidate', mode: 'scripted', repeat: 2, backend: fixtureBackend(), transport: () => fixtureTransport('api_read', 'working'),
    });
    const { report, exitCode } = compareRuns(apiPass, candidate, true);
    expect(exitCode).toBe(0);
    expect(report.passRateDeltaPercentagePoints).toBeNull();
    expect([report.baseline.counts.planned, report.candidate.counts.planned]).toEqual([1, 2]);
  });
  const changed: [string, (r: RunReport) => void][] = [
    ['cancelled', r => { r.status = 'cancelled'; r.control = null; }],
    ['mode', r => { r.mode = 'live'; r.model.provider = 'openai'; }],
    ['starting help', r => { const c = caseTemplate('api_read'); c.startPath = '/docs/quickstart'; r.caseFingerprint = caseFingerprint(c); }],
    ['fixture ID', r => { r.target.fixtureId += '-2'; }],
    ['CLI version', r => { r.runner.version += '-next'; }],
    ['policy', r => { r.runner.policyVersion += '-2'; }],
    ['budgets', r => { Object.assign(r.runner.budgets, { productGets: 9 }); }],
    ['requested model', r => { r.model.requested += '-2'; }],
    ['resolved model', r => { r.model.resolved[0] += '-2'; }],
    ['changing model', r => { r.model.resolved.push('changed'); }],
    ['unknown model', r => { r.model.resolved = []; }],
    ['control path', r => {
      if ('apiPath' in r.requirements) {
        r.requirements.apiPath = '/v2/items';
        r.requirements.requiredDocsExcerptDigest = stringDigest('GET /v2/items');
        const excerpt = r.attempts[0].assertions.find(a => a.id === 'api.docs_excerpt')!;
        excerpt.expected = excerpt.observed = 'GET /v2/items';
      }
      for (const e of [...r.attempts[0].events, ...r.control!.events]) if (e.kind === 'api') e.path = '/v2/items';
    }],
    ['control assertion order', r => {
      if ('assertionIds' in r.requirements) r.requirements.assertionIds.reverse();
      for (const assessment of [...r.attempts, r.control!]) {
        const i = assessment.assertions.findIndex(s => s.id === 'items-array');
        const a = assessment.assertions;
        [a[i], a[i + 1]] = [a[i + 1], a[i]];
      }
    }],
    ['control expectation', r => {
      for (const assessment of [...r.attempts, r.control!]) {
        Object.assign(assessment.assertions.find(s => s.id === 'items-array')!, { expected: 'object', observed: 'object' });
      }
    }],
  ];
  it.each(changed)('refuses a gate on mismatched %s', (_label, modify) => {
    const candidate = structuredClone(apiPass);
    modify(candidate);
    const { report, exitCode } = compareRuns(apiPass, candidate, true);
    expect(exitCode).toBe(2);
    expect(report).toMatchObject({ compatible: false, controlChange: 'unavailable' });
    expect(report.mismatches.length).toBeGreaterThan(0);
  });
  it('checks Ollama digests even when model names match', () => {
    const before = structuredClone(apiPass);
    before.mode = 'live';
    Object.assign(before.model, { provider: 'ollama', digest: 'a'.repeat(64) });
    const after = structuredClone(before);
    after.model.digest = 'b'.repeat(64);
    expect(compareRuns(before, after, true).exitCode).toBe(2);
    after.model.digest = null;
    expect(compareRuns(after, after, true).exitCode).toBe(2);
  });
});
describe('loaded evidence consistency', () => {
  const changed: [string, (r: RunReport) => void][] = [
    ['counts', r => { r.counts.pass = 0; }],
    ['duplicate ordinal', r => { r.attempts[0].ordinal = 2; }],
    ['foreign actor evidence', r => { r.attempts[0].assertions[0].evidenceIds = ['control-e1']; }],
    ['invented event', r => { r.control!.assertions[0].evidenceIds = ['control-e9']; }],
    ['evidence from actor', r => { r.control!.assertions[0].evidenceIds = ['a1-e1']; }],
    ['contradictory aggregate', r => { r.control!.verdict = 'fail'; r.control!.code = 'POINTER_MISMATCH'; }],
    ['unobserved status', r => { delete r.control!.events[0].status; }],
    ['status mismatch concealed', r => { r.control!.events[0].status = 404; }],
    ['unobserved docs', r => { r.attempts[0].assertions = r.attempts[0].assertions.filter(a => a.id !== 'api.docs'); }],
    ['missing actor requirements', r => { r.attempts[0].assertions = r.attempts[0].assertions.filter(a => a.id === 'api.status'); }],
    ['actor HTTP mismatch', r => { r.attempts[0].events.find(e => e.kind === 'api')!.status = 404; }],
    ['actor finish contradiction', r => { r.attempts[0].disposition = 'stop'; }],
    ['control request path', r => { r.control!.events[0].path = '/elsewhere'; }],
    ['unknown extra payload', r => { Object.assign(r.control!.events[0], { body: 'raw' }); }],
    ['missing direct control', r => { r.control = null; }],
    ['empty assertions', r => { r.control!.assertions = []; }],
    ['passing a missing pointer', r => { r.control!.assertions[2].observed = { missing: true }; }],
    ['passing the wrong type', r => { r.control!.assertions[2].observed = 'object'; }],
    ['failed matching type', r => { const a = r.control!.assertions[2]; a.verdict = 'fail'; a.code = 'POINTER_MISMATCH'; r.control!.verdict = 'fail'; r.control!.code = a.code; }],
    ['duplicate assertion ID', r => { r.control!.assertions.push(r.control!.assertions[2]); }],
    ['unsupported schema', r => { Object.assign(r, { schemaVersion: 42 }); }],
  ];
  it.each(changed)('rejects %s', (_label, modify) => {
    const r = structuredClone(apiPass);
    modify(r);
    expect(() => validateRunReport(r)).toThrow();
  });
  it('rejects actor assertions linked to the wrong local observation or a later docs read', () => {
    const actor = structuredClone(apiPass);
    const attempt = actor.attempts[0];
    const required = attempt.assertions.find(a => a.id === 'api.docs')!;
    const status = attempt.assertions.find(a => a.id === 'api.status')!;
    status.evidenceIds = [required.evidenceIds[0]];
    expect(() => validateRunReport(actor)).toThrow();
    const swapped = structuredClone(apiPass);
    const a = swapped.attempts[0];
    const [page, read] = a.assertions.find(s => s.id === 'api.docs')!.evidenceIds;
    const before = a.events.find(e => e.id === page)!;
    const after = a.events.find(e => e.id === read)!;
    [before.kind, after.kind] = [after.kind, before.kind];
    [before.path, after.path] = [after.path, before.path];
    for (const assertion of a.assertions) {
      assertion.evidenceIds = assertion.evidenceIds.map(id => id === page ? read : id === read ? page : id);
    }
    expect(() => validateRunReport(swapped)).toThrow();
  });
  it('rejects a reported conclusive failure from a blocked HTTP status', () => {
    for (const httpStatus of [302, 429]) {
      const run = structuredClone(apiIncomplete);
      const ctrl = run.control!;
      delete ctrl.events[0].code;
      ctrl.events[0].status = httpStatus;
      Object.assign(ctrl.assertions[0], { verdict: 'fail', code: 'STATUS_MISMATCH', observed: httpStatus });
      Object.assign(ctrl, { verdict: 'fail', code: 'STATUS_MISMATCH' });
      expect(() => validateRunReport(run)).toThrow();
    }
  });
  it('round-trips bounded scalar summaries and distinguishes a container from its type name', async () => {
    const prefix = 'prefix'.repeat(60);
    const c = caseTemplate('api_read');
    if (c.kind !== 'api_read') throw new Error('expected API template');
    c.expect.assertions = [
      { id: 'long', pointer: '/str', op: 'equals', value: prefix + 'a' },
      { id: 'literal', pointer: '/literal', op: 'equals', value: 'array' },
    ];
    async function run(str: string, literal: unknown) {
      return runJourney(c, { mode: 'scripted', target: 'baseline', repeat: 1, backend: fixtureBackend(),
        transport: () => async (url, signal) => url.pathname !== '/v1/items' ? fixtureTransport('api_read', 'working')(url, signal) :
          { status: 200, mediaType: 'application/json', body: Buffer.from(JSON.stringify({ str, literal })) } });
    }
    const [ok, mismatch, array] = await Promise.all([run(prefix + 'a', 'array'), run(prefix + 'b', 'array'), run(prefix + 'a', [])]);
    expect(compareRuns(ok, mismatch, true).exitCode).toBe(1);
    expect(compareRuns(ok, array, true).exitCode).toBe(1);
    const assertion = mismatch.control!.assertions[2];
    expect(assertion.expected).toMatchObject({ preview: expect.any(String), sha256: expect.any(String) });
    expect(assertion.observed).toMatchObject({ preview: expect.any(String), sha256: expect.any(String) });
    const tampered = structuredClone(mismatch);
    tampered.control!.assertions[2].observed = tampered.control!.assertions[2].expected;
    expect(() => validateRunReport(tampered)).toThrow();
  });
  it('matches a long required docs path to its bounded assertion summary', async () => {
    const c = caseTemplate('api_read');
    if (c.kind !== 'api_read') throw new Error('expected API template');
    c.startPath = '/docs/' + 'guide'.repeat(70);
    c.expect.requiredDocsPath = c.startPath;
    const run = await runJourney(c, { mode: 'scripted', target: 'baseline', repeat: 1, backend: fixtureBackend(),
      transport: () => async (url, signal) => url.pathname === c.startPath ?
        { status: 200, mediaType: 'text/plain', body: Buffer.from('Read with GET /v1/items') } : fixtureTransport('api_read', 'working')(url, signal) });
    expect(run.counts.pass).toBe(1);
    expect(compareRuns(run, run, true).exitCode).toBe(0);
  });
  it('applies a 4 MiB cap before comparing file content', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'journey-compare-'));
    try {
      const path = join(dir, 'report.json');
      await writeFile(path, Buffer.alloc(4 * 1024 * 1024 + 1));
      await expect(readRunReport(path)).rejects.toThrow('4194304');
      await writeFile(path, JSON.stringify(apiPass));
      expect(await readRunReport(path)).toMatchObject({ runId: apiPass.runId });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
