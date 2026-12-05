import { canonicalJson } from './case.js';
import type { Control, ModelIdentity, RunReport } from './contracts.js';
import { validateRunReport } from './report-validation.js';

type ControlChange = 'regression' | 'recovery' | 'unchanged' | 'changed-failure' | 'unavailable';

function stableModel(model: ModelIdentity): boolean {
  return model.resolved.length === 1 && (model.provider !== 'ollama' || model.digest !== null);
}

/** A status or JSON failure short-circuits later checks. Verify the observed
 * part of the control contract, including author check IDs, values and order. */
function matchedControls(left: Control, right: Control): boolean {
  if (left.events[0].path !== right.events[0].path) return false;
  const overlap = Math.min(left.assertions.length, right.assertions.length);
  for (let i = 0; i < overlap; i++) {
    const before = left.assertions[i];
    const after = right.assertions[i];
    if (before.id !== after.id || canonicalJson(before.expected) !== canonicalJson(after.expected)) return false;
  }
  return true;
}
function compatibility(a: RunReport, b: RunReport): string[] {
  const differences: string[] = [];
  if (a.schemaVersion !== b.schemaVersion) differences.push('run schema version');
  if (a.status !== 'completed' || b.status !== 'completed') differences.push('cancelled run');
  if (a.mode !== b.mode) differences.push('mode');
  if (a.caseKind !== b.caseKind || a.caseId !== b.caseId || a.caseFingerprint !== b.caseFingerprint) differences.push('case identity or fingerprint');
  if (canonicalJson(a.requirements) !== canonicalJson(b.requirements)) differences.push('required evidence paths or assertions');
  if (a.target.fixtureId !== b.target.fixtureId) differences.push('fixture ID');
  if (a.runner.version !== b.runner.version) differences.push('CLI version');
  if (a.runner.policyVersion !== b.runner.policyVersion) differences.push('policy version');
  if (canonicalJson(a.runner.budgets) !== canonicalJson(b.runner.budgets)) differences.push('effective budgets');
  if (!stableModel(a.model) || !stableModel(b.model)) differences.push('unresolved or changing model identity');
  else if (canonicalJson(a.model) !== canonicalJson(b.model)) differences.push('model identity');
  if (a.control && b.control && !matchedControls(a.control, b.control)) differences.push('direct control path or assertions');
  return differences;
}
function controlChange(before: Control | null, after: Control | null): ControlChange {
  if (!before || !after || before.verdict === 'inconclusive' || after.verdict === 'inconclusive') return 'unavailable';
  if (before.verdict === 'fail' && after.verdict === 'fail') {
    const prior = new Map(before.assertions.map(a => [a.id, a.verdict]));
    const failures = after.assertions.filter(a => a.verdict === 'fail');
    if (failures.some(a => prior.get(a.id) === 'pass')) return 'regression';
    const failureIds = (control: Control) => control.assertions.filter(a => a.verdict === 'fail').map(a => [a.id, a.code]);
    if (canonicalJson(failureIds(before)) !== canonicalJson(failureIds(after))) return 'changed-failure';
  }
  if (before.verdict === after.verdict) return 'unchanged';
  return before.verdict === 'pass' ? 'regression' : 'recovery';
}
function side(run: RunReport) {
  return { runId: run.runId, status: run.status, counts: run.counts, target: run.target,
    attempts: run.attempts.map(({ ordinal, verdict, assertions, events, code }) =>
      ({ ordinal, verdict, ...(code && { code }), assertions, events })), control: run.control };
}
export interface JourneyComparison {
  schemaVersion: 1;
  kind: 'journey_comparison';
  compatible: boolean;
  mismatches: string[];
  baseline: ReturnType<typeof side>;
  candidate: ReturnType<typeof side>;
  controlChange: ControlChange;
  passRateDeltaPercentagePoints: number | null;
}
export function compareRuns(before: unknown, after: unknown, gate = false): { report: JourneyComparison; exitCode: 0 | 1 | 2 } {
  return compareValidatedRuns(validateRunReport(before), validateRunReport(after), gate);
}

export function compareValidatedRuns(a: RunReport, b: RunReport, gate = false): { report: JourneyComparison; exitCode: 0 | 1 | 2 } {
  const mismatches = compatibility(a, b);
  const compatible = !mismatches.length;
  const change = compatible ? controlChange(a.control, b.control) : 'unavailable';
  const report: JourneyComparison = {
    schemaVersion: 1, kind: 'journey_comparison', compatible, mismatches,
    baseline: side(a), candidate: side(b), controlChange: change,
    passRateDeltaPercentagePoints: compatible && a.counts.planned === b.counts.planned ?
      Number(((b.counts.pass - a.counts.pass) * 100 / a.counts.planned).toFixed(2)) : null,
  };
  const exitCode = !compatible || (gate && change === 'unavailable') ? 2 : (gate && change === 'regression') ? 1 : 0;
  return { report, exitCode };
}
