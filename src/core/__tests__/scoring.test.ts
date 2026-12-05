import { expect, it } from "vitest";
import { checkCoverage, scoreChecks } from "../scoring.js";
import type { Check } from "../types.js";

it("uses measured weights for the score and counts eligible checks for measurement", () => {
  const checks: Check[] = [
    { id: "a", label: "A", status: "pass" },
    { id: "b", label: "B", status: "partial" },
    { id: "c", label: "C", status: "fail" },
    { id: "d", label: "D", status: "error" },
    { id: "e", label: "E", status: "pass", data: { policy: "skip" } },
  ];
  const weights = { a: 2, b: 2, c: 1, d: 4, e: 10 };
  expect(checkCoverage(checks)).toEqual({ measured: 3, eligible: 4 });
  expect(scoreChecks(checks, weights, 60)).toEqual({ score: 60, scoreLabel: "pass" });
  expect(scoreChecks(checks, weights, 80, 60)).toEqual({ score: 60, scoreLabel: "partial" });
  expect(scoreChecks(checks.slice(3), weights)).toEqual({ score: null, scoreLabel: null });
});
