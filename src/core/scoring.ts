import type { Check, BridgeResult } from "./types.js";

export function scoreLabel(score: number, pass = 80, partial = 40) {
  return score >= pass ? "pass" : score >= partial ? "partial" : "fail";
}

/** Checks a policy skip leaves out are not eligible; an eligible check with status error is unmeasured. */
export function checkCoverage(checks: readonly Check[]): NonNullable<BridgeResult["measurement"]> {
  const eligible = checks.filter(check => check.data?.policy !== "skip");
  return { measured: eligible.filter(check => check.status !== "error").length, eligible: eligible.length };
}

/** Include measured, applicable checks only. Each bridge owns its weights and thresholds. */
export function scoreChecks(
  checks: readonly Check[],
  weights: Readonly<Record<string, number>> = {},
  pass = 80,
  partial = 40,
): Pick<BridgeResult, "score" | "scoreLabel"> {
  let earned = 0;
  let possible = 0;
  for (const check of checks) {
    if (check.status === "error" || check.data?.policy === "skip") continue;
    const weight = weights[check.id] ?? 1;
    possible += weight;
    if (check.status === "pass") earned += weight;
    if (check.status === "partial") earned += weight / 2;
  }
  if (!possible) return { score: null, scoreLabel: null };
  const score = Math.round(100 * earned / possible);
  return { score, scoreLabel: scoreLabel(score, pass, partial) };
}
