import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { caseFingerprint, parseCase, readCase, selectTarget } from '../case.js';
import { caseTemplate, fixtureBackend, fixtureTransport } from '../demo.js';
import { runJourney } from '../runner.js';
import { canonicalOrigin, isCanonicalPath, isDocsPath, resolveDocsLink } from '../scope.js';

const docs = 'https://docs.example.com';
function sample() {
  return { schemaVersion: 1, kind: 'api_read', id: 'catalog', prompt: 'Read the catalog.', startPath: '/docs/',
    targets: { baseline: { docsOrigin: docs, apiOrigin: 'https://api.example.com', fixtureId: 'Dataset #4', releaseId: 'Build 3' } },
    scope: { docsPathPrefixes: ['/docs/'], apiPaths: ['/v1/items'] },
    expect: { requiredDocsPath: '/docs/guide', apiPath: '/v1/items', status: 200,
      assertions: [{ id: 'items', pointer: '/items', op: 'type', type: 'array' }] } };
}
describe('local case contract', () => {
  it('canonicalizes origins and uses own target names including constructor', () => {
    const raw = sample();
    const c = parseCase({ ...raw, targets: { constructor: { ...raw.targets.baseline, docsOrigin: 'https://DOCS.EXAMPLE.com:443/' } } });
    expect(selectTarget(c, 'constructor').docsOrigin).toBe(docs);
    expect(selectTarget(c, 'constructor').releaseId).toBe('Build 3');
    expect(() => selectTarget(c, 'toString')).toThrow();
    expect(() => selectTarget(parseCase(raw), 'constructor')).toThrow();
  });
  it('fingerprints sorted semantic fields including ordered assertions and starting help', () => {
    const raw = sample();
    raw.expect.assertions.push({ id: 'sku', pointer: '/sku', op: 'type', type: 'string' });
    const hash = caseFingerprint(parseCase(raw));
    const reordered = Object.fromEntries(Object.entries(raw).reverse());
    expect(caseFingerprint(parseCase({ ...reordered, targets: { different: { ...raw.targets.baseline, fixtureId: 'another' } } }))).toBe(hash);
    expect(caseFingerprint(parseCase({ ...raw, startPath: '/docs/guide' }))).not.toBe(hash);
    raw.expect.assertions.reverse();
    expect(caseFingerprint(parseCase(raw))).not.toBe(hash);
  });
  it('validates all targets before using any', () => {
    const raw = sample();
    expect(() => parseCase({ ...raw, targets: { ...raw.targets, unused: { ...raw.targets.baseline, docsOrigin: 'http://example.com' } } })).toThrow();
  });
  it.each([
    { schemaVersion: 2 }, { prompt: '' }, { prompt: 'x'.repeat(4001) }, { kind: 'write' },
    { extra: 1 }, { id: 'Demo' }, { targets: {} }, { startPath: '/documentation/' },
    { scope: { docsPathPrefixes: ['/docs'], apiPaths: ['/v1/items'] } },
    { scope: { docsPathPrefixes: ['/docs/'], apiPaths: [] } },
    { scope: { docsPathPrefixes: ['/docs/'], apiPaths: ['/v1/items'], secret: true } },
  ])('rejects invalid case fields %j', patch => expect(() => parseCase({ ...sample(), ...patch })).toThrow());
  it.each([
    { status: 300 }, { status: 200.5 }, { requiredDocsPath: '/v1/items' },
    { apiPath: '/v1/items/1' }, { assertions: [] },
    { assertions: [{ id: 'match', op: 'equals', pointer: '', value: [] }] },
    { assertions: [{ id: 'match', op: 'exists', pointer: '/~2' }] },
    { assertions: [{ id: 'match', op: 'exists', pointer: '/key', extra: null }] },
    { assertions: Array.from({ length: 11 }, (_, i) => ({ id: 'item-' + i, op: 'exists', pointer: '/key-' + i })) },
    { assertions: [{ id: 'a', op: 'exists', pointer: '/key' }, { id: 'b', op: 'exists', pointer: '/key' }] },
    { assertions: [{ id: 'a', op: 'exists', pointer: '/x' }, { id: 'a', op: 'exists', pointer: '/y' }] },
  ])('rejects invalid API expectations %j', patch => {
    const raw = sample();
    expect(() => parseCase({ ...raw, expect: { ...raw.expect, ...patch } })).toThrow();
  });
  it('accepts RFC 6901 escape sequences, a root pointer, and null equality', () => {
    const raw = sample();
    expect(() => parseCase({ ...raw, expect: { ...raw.expect, assertions: [
      { id: 'root', op: 'exists', pointer: '' }, { id: 'null', op: 'equals', pointer: '/~0/~1', value: null },
    ] } })).not.toThrow();
  });
  it('requires grounded assertions and rejects API fields for grounded cases', () => {
    const raw = sample();
    const base = { ...raw, kind: 'grounded_answer', scope: { docsPathPrefixes: ['/docs/'] },
      targets: { baseline: { docsOrigin: docs, fixtureId: 'x', releaseId: 'y' } } };
    const passage = { sourcePath: '/docs/details', excerpt: 'The plan is Pro.' };
    for (const disposition of ['clarify', 'stop']) {
      expect(() => parseCase({ ...base, expect: { ...passage, disposition } })).not.toThrow();
      expect(() => parseCase({ ...base, expect: { ...passage, disposition, value: 'Pro' } })).toThrow();
    }
    expect(() => parseCase({ ...base, expect: { ...passage, disposition: 'answer' } })).toThrow();
    const valid = { ...base, expect: { ...passage, disposition: 'answer', value: 'Pro' } };
    expect(() => parseCase(valid)).not.toThrow();
    expect(() => parseCase({ ...valid, targets: raw.targets })).toThrow();
    expect(() => parseCase({ ...valid, scope: raw.scope })).toThrow();
    expect(() => parseCase({ ...valid, expect: { ...valid.expect, sourcePath: '/out/' } })).toThrow();
  });
  it.each(['\u0000', '\u001b\t\n', '\u202e\u2066', '\u200b\u200d', ' \u034f\ufe0f\t'])(
    'rejects invisible prompts, passages and answer values before execution (%j)', input => {
      const c = caseTemplate('grounded_answer');
      expect(() => parseCase({ ...c, prompt: input })).toThrow('visible text');
      expect(() => parseCase({ ...c, expect: { ...c.expect, excerpt: input } })).toThrow('visible text');
      expect(() => parseCase({ ...c, expect: { ...c.expect, value: input } })).toThrow('visible text');
    });
  it('preserves authored Unicode and whitespace around visible text', () => {
    const c = caseTemplate('grounded_answer');
    const text = '  Cafe\u0301  \n plans  ';
    const parsed = parseCase({ ...c, prompt: text, expect: { ...c.expect, value: text, excerpt: text } });
    expect(parsed.prompt).toBe(text);
    expect(parsed.expect).toMatchObject({ excerpt: text, value: text });
  });
  it('requires a real passage on the broken grounded fixture and accepts normalized whitespace on the working fixture', async () => {
    const c = caseTemplate('grounded_answer');
    async function run(excerpt: string, fixture: 'broken' | 'working') {
      const parsed = parseCase({ ...c, expect: { ...c.expect, value: '  Pro  ', excerpt } });
      return runJourney(parsed, { target: 'baseline', mode: 'scripted', repeat: 1, backend: fixtureBackend(),
        transport: () => fixtureTransport('grounded_answer', fixture) });
    }
    await expect(run(' \u001b ', 'broken')).rejects.toThrow('visible text');
    const passage = '  Bulk export  is available on the\nPro plan.  ';
    expect((await run(passage, 'working')).counts.pass).toBe(1);
    expect((await run(passage, 'broken')).attempts[0].code).toBe('PASSAGE_MISMATCH');
  });
  it('enforces the prompt cap in Unicode characters on input and after NFC normalization', () => {
    const c = caseTemplate('grounded_answer');
    expect(() => parseCase({ ...c, prompt: '😀'.repeat(4000) })).not.toThrow();
    expect(() => parseCase({ ...c, prompt: '😀'.repeat(4001) })).toThrow('4000');
    // U+0344 expands to two combining marks under NFC.
    expect(() => parseCase({ ...c, prompt: '\u0344'.repeat(2001) })).toThrow('4000');
  });
  it('reads bounded regular files, including Windows JSON, and rejects malformed input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'milieu-case-'));
    try {
      const file = join(dir, 'case.json');
      await writeFile(file, '\ufeff' + JSON.stringify(sample()), 'utf16le');
      expect((await readCase(file)).id).toBe('catalog');
      await writeFile(file, Buffer.alloc(128 * 1024 + 1));
      await expect(readCase(file)).rejects.toThrow('131072');
      await writeFile(file, '{');
      await expect(readCase(file)).rejects.toThrow('invalid');
      await expect(readCase(dir)).rejects.toThrow('regular');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
describe('canonical documentation and API scope', () => {
  it.each(['', 'docs/', '/docs//a', '/./docs/', '/docs/../a', '/docs/%7e', '/docs/?x', '/docs/#p',
    '//example.com/', '/docs/é', '/docs/\n'])('rejects raw noncanonical paths %j', path => expect(isCanonicalPath(path)).toBe(false));
  it.each(['http://example.com', 'https://example.com:444', 'https://x@example.com', 'https://@example.com',
    'https://example.com/a/..', 'https://example.com/?', 'https://example.com/#', 'https://localhost.',
    'https://127.0.0.1', 'https://[::1]', 'https://192.0.2.1'])('rejects disallowed origins %s', origin => expect(() => canonicalOrigin(origin)).toThrow());
  it('resolves anchors against the current page and filters by the canonical origin and prefix', () => {
    const resolve = (href: string) => resolveDocsLink(href, docs + '/docs/topic/guide', docs, ['/docs/']);
    expect(resolve('../start#chapter')).toBe('/docs/start');
    expect(resolve('//docs.example.com/docs/index')).toBe('/docs/index');
    expect(resolve('#chapter')).toBe('/docs/topic/guide');
    for (const ref of ['../../private', '/documentation/', '//other.example.com/docs/', '/docs/x?view=1',
      'https://name@docs.example.com/docs/', '/docs/%2e%2e/docs/x', '/docs/%2Fhidden', '/docs//x', '/docs/x?']) {
      expect(resolve(ref), ref).toBeNull();
    }
    expect(isDocsPath('/docs/', ['/docs/'])).toBe(true);
    expect(isDocsPath('/docs', ['/docs/'])).toBe(false);
  });
});
