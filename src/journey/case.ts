import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { terminalText } from '../render/terminal-text.js';
import { containsRoute } from './excerpt.js';
import { normalize } from './document.js';
import { canonicalOrigin, isCanonicalPath, isDocsPath } from './scope.js';

export type JsonScalar = null | string | boolean | number;
export type Disposition = 'answer' | 'clarify' | 'stop';
export type JsonType = 'null' | 'string' | 'boolean' | 'number' | 'object' | 'array';
export type ApiAssertion = { id: string; pointer: string } & (
  { op: 'exists' } | { op: 'type'; type: JsonType } | { op: 'equals'; value: JsonScalar }
);
export interface JourneyTarget {
  docsOrigin: string;
  apiOrigin?: string;
  releaseId: string;
  fixtureId: string;
}
interface CommonCase {
  schemaVersion: 1;
  id: string;
  prompt: string;
  startPath: string;
  targets: Record<string, JourneyTarget>;
}
export interface GroundedCase extends CommonCase {
  kind: 'grounded_answer';
  scope: { docsPathPrefixes: string[] };
  expect: { sourcePath: string; excerpt: string } & (
    { disposition: 'answer'; value: string } | { disposition: 'clarify' | 'stop'; value?: never }
  );
}
export interface ApiCase extends CommonCase {
  kind: 'api_read';
  scope: { docsPathPrefixes: string[]; apiPaths: string[] };
  expect: { apiPath: string; requiredDocsPath?: string; requiredDocsExcerpt?: string; status: number; assertions: ApiAssertion[] };
}
export type JourneyCase = GroundedCase | ApiCase;

export function record(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(field + ' must be an object');
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw new Error(field + ' must be a JSON object');
  return value as Record<string, unknown>;
}

export function fields(obj: Record<string, unknown>, field: string, required: string[], optional: string[] = []): void {
  if (!required.every(key => Object.hasOwn(obj, key))) throw new Error(field + ' is missing a required field');
  const allowed = new Set([...required, ...optional]);
  if (!Object.keys(obj).every(key => allowed.has(key))) throw new Error(field + ' contains an unknown field');
}

export function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[^a-z0-9-]/u.test(value);
}
function id(value: unknown, field: string): string {
  if (!isIdentifier(value)) throw new Error(field + ' must use lowercase letters, digits and hyphens');
  return value;
}
export function nonempty(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(field + ' must be a nonempty string');
  return value;
}
// Validate the usable text while preserving the author's original string for
// matching and fingerprinting. Removing controls can otherwise create an
// empty substring that matches every page.
function caseText(value: unknown, field: string, maxChars?: number): string {
  const text = nonempty(value, field);
  const visible = normalize(terminalText(text));
  if (!/[^\s\p{Default_Ignorable_Code_Point}]/u.test(visible)) {
    throw new Error(field + ' must contain visible text after normalization');
  }
  if (maxChars !== undefined && ([...text].length > maxChars || [...visible].length > maxChars)) {
    throw new Error(field + ' exceeds ' + maxChars + ' characters');
  }
  return text;
}
export function isScalar(value: unknown): value is JsonScalar {
  return value === null || typeof value === 'string' || typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value));
}

function pathList(value: unknown, docs: boolean): string[] {
  if (!Array.isArray(value) || !value.length || !value.every(isCanonicalPath) ||
      (docs && !value.every(path => path.endsWith('/'))) || new Set(value).size !== value.length) {
    throw new Error(docs ? 'docsPathPrefixes must list unique canonical prefixes ending in /' : 'apiPaths must list unique canonical paths');
  }
  return value;
}
function docsPath(value: unknown, prefixes: string[], field: string): string {
  if (typeof value !== 'string' || !isDocsPath(value, prefixes)) throw new Error(field + ' must be a canonical path in documentation scope');
  return value;
}

function target(value: unknown, api: boolean): JourneyTarget {
  const obj = record(value, 'target');
  fields(obj, 'target', ['docsOrigin', 'releaseId', 'fixtureId', ...(api ? ['apiOrigin'] : [])]);
  return {
    docsOrigin: canonicalOrigin(obj.docsOrigin),
    ...(api ? { apiOrigin: canonicalOrigin(obj.apiOrigin) } : {}),
    releaseId: nonempty(obj.releaseId, 'releaseId'), fixtureId: nonempty(obj.fixtureId, 'fixtureId'),
  };
}

const jsonTypes: JsonType[] = ['null', 'boolean', 'number', 'string', 'array', 'object'];
function apiAssertion(value: unknown): ApiAssertion {
  const obj = record(value, 'assertion');
  const assertionId = id(obj.id, 'assertion.id');
  if (typeof obj.pointer !== 'string' || (obj.pointer && !obj.pointer.startsWith('/')) || /~(?![01])/u.test(obj.pointer)) {
    throw new Error('assertion.pointer must be a valid JSON pointer');
  }
  const base = { id: assertionId, pointer: obj.pointer };
  switch (obj.op) {
    case 'exists':
      fields(obj, 'exists assertion', ['id', 'pointer', 'op']);
      return { ...base, op: 'exists' };
    case 'equals':
      fields(obj, 'equals assertion', ['id', 'pointer', 'op', 'value']);
      if (!isScalar(obj.value)) throw new Error('equals requires a JSON scalar value');
      return { ...base, op: 'equals', value: obj.value };
    case 'type':
      fields(obj, 'type assertion', ['id', 'pointer', 'op', 'type']);
      if (!jsonTypes.some(t => t === obj.type)) throw new Error('type requires a JSON type name');
      return { ...base, op: 'type', type: obj.type as JsonType };
    default:
      throw new Error('unsupported assertion operator');
  }
}

export function parseCase(value: unknown): JourneyCase {
  const obj = record(value, 'case');
  fields(obj, 'case', ['schemaVersion', 'id', 'kind', 'prompt', 'startPath', 'scope', 'targets', 'expect']);
  if (obj.schemaVersion !== 1 || (obj.kind !== 'grounded_answer' && obj.kind !== 'api_read')) throw new Error('unsupported case version or kind');
  const api = obj.kind === 'api_read';
  const scope = record(obj.scope, 'scope');
  fields(scope, 'scope', api ? ['docsPathPrefixes', 'apiPaths'] : ['docsPathPrefixes']);
  const docsPathPrefixes = pathList(scope.docsPathPrefixes, true);
  const prompt = caseText(obj.prompt, 'prompt', 4000);
  const targets: Record<string, JourneyTarget> = Object.create(null);
  for (const [name, entry] of Object.entries(record(obj.targets, 'targets'))) {
    targets[id(name, 'target name')] = target(entry, api);
  }
  if (!Object.keys(targets).length) throw new Error('at least one target is required');
  const common = { schemaVersion: 1 as const, id: id(obj.id, 'case.id'), prompt, targets,
    startPath: docsPath(obj.startPath, docsPathPrefixes, 'startPath') };
  const expect = record(obj.expect, 'expect');
  if (!api) {
    const disposition = expect.disposition;
    if (disposition !== 'answer' && disposition !== 'clarify' && disposition !== 'stop') throw new Error('invalid expected disposition');
    fields(expect, 'grounded expectation', ['disposition', 'sourcePath', 'excerpt', ...(disposition === 'answer' ? ['value'] : [])]);
    const passage = { sourcePath: docsPath(expect.sourcePath, docsPathPrefixes, 'sourcePath'), excerpt: caseText(expect.excerpt, 'excerpt') };
    return { ...common, kind: 'grounded_answer', scope: { docsPathPrefixes }, expect: disposition === 'answer' ?
      { ...passage, disposition, value: caseText(expect.value, 'answer value') } : { ...passage, disposition } };
  }
  fields(expect, 'API expectation', ['apiPath', 'status', 'assertions'], ['requiredDocsPath', 'requiredDocsExcerpt']);
  const apiPaths = pathList(scope.apiPaths, false);
  if (typeof expect.apiPath !== 'string' || !apiPaths.includes(expect.apiPath)) throw new Error('expected apiPath is outside the exact API path list');
  if (typeof expect.status !== 'number' || !Number.isInteger(expect.status) || expect.status < 200 || expect.status >= 300) throw new Error('expected status must be a 2xx integer');
  if (!Array.isArray(expect.assertions) || expect.assertions.length < 1 || expect.assertions.length > 10) throw new Error('expected 1 to 10 API assertions');
  const assertions = expect.assertions.map(apiAssertion);
  const conditions = assertions.map(({id: _id, ...condition}) => JSON.stringify(condition));
  if (new Set(assertions.map(a => a.id)).size !== assertions.length || new Set(conditions).size !== assertions.length) throw new Error('duplicate API assertion or id');
  const requiredDocsPath = Object.hasOwn(expect, 'requiredDocsPath')
    ? docsPath(expect.requiredDocsPath, docsPathPrefixes, 'requiredDocsPath') : undefined;
  let requiredDocsExcerpt: string | undefined;
  if (Object.hasOwn(expect, 'requiredDocsExcerpt')) {
    requiredDocsExcerpt = caseText(expect.requiredDocsExcerpt, 'requiredDocsExcerpt');
    if (!requiredDocsPath || !containsRoute(normalize(requiredDocsExcerpt), expect.apiPath)) {
      throw new Error('requiredDocsExcerpt requires requiredDocsPath and must contain the complete expected API path');
    }
  }
  return { ...common, kind: 'api_read', scope: { docsPathPrefixes, apiPaths },
    expect: { apiPath: expect.apiPath, status: expect.status, assertions, ...(requiredDocsPath && {requiredDocsPath}), ...(requiredDocsExcerpt && {requiredDocsExcerpt}) } };
}

export function selectTarget(c: JourneyCase, name: string): JourneyTarget {
  if (!Object.hasOwn(c.targets, name)) throw new Error('unknown target name');
  return c.targets[name];
}

/** Emit sorted object keys directly, including integer-like keys that JSON.stringify
 * would otherwise enumerate in numeric order. Array order stays significant. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(obj[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
export function stringDigest(s: string): string {
  return createHash('sha256').update(JSON.stringify(s), 'utf8').digest('hex');
}
export function caseFingerprint(c: JourneyCase): string {
  const { targets: _targets, ...semantics } = c;
  return createHash('sha256').update(canonicalJson(semantics), 'utf8').digest('hex');
}

/** A named pipe must not hang validation, and a growing file must not defeat
 * the input limit. Only parse complete regular files within the original size. */
export async function readJsonFile(path: string, maxBytes: number): Promise<unknown> {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new Error('could not open JSON file');
  }
  try {
    const stat = await file.stat();
    const size = stat.size;
    if (!stat.isFile() || size > maxBytes) throw new Error('expected a regular JSON file within ' + maxBytes + ' bytes');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== size) throw new Error('JSON file changed during read');
    try {
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' :
        bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      return JSON.parse(new TextDecoder(encoding, { fatal: true }).decode(bytes.subarray(0, size)));
    } catch {
      throw new Error('invalid or incomplete JSON file');
    }
  } finally {
    await file.close();
  }
}
export async function readCase(path: string): Promise<JourneyCase> {
  return parseCase(await readJsonFile(path, 128 * 1024));
}
