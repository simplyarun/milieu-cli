import { isRecord } from "../utils/record.js";
import { checkCoverage } from "./scoring.js";
import { BRIDGE_NAMES } from "./types.js";
import type { ScanResult } from "./types.js";
const CHECK_STATUSES = new Set(["pass", "partial", "fail", "error"]);
const SCORE_LABELS = new Set(["pass", "partial", "fail"]);

export function reportOrigin(raw: string): string {
  const url = URL.parse(raw);
  if (!url || url.username || url.password || !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(raw) || url.href !== url.origin + "/") {
    throw new Error("Expected an absolute HTTP(S) origin without a path, credentials, query or fragment.");
  }
  return url.origin;
}

function isScore(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function isDuration(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Normalize historical saved reports into the ordered tuple used by current consumers. */
export function parseScanReport(input: unknown): ScanResult {
  let value = input;
  if (isRecord(input) && Array.isArray(input.bridges) && input.bridges.length === BRIDGE_NAMES.length &&
      input.bridges.every(bridge => isRecord(bridge) && typeof bridge.id === "number")) {
    const reordered = input.bridges.some((bridge, index) => bridge.id !== index + 1);
    let bridges = reordered ? [...input.bridges].sort((a, b) => a.id - b.id) : input.bridges;
    // 0.3.2 wrote 0/fail for skipped scored bridges after a reachability abort.
    if (input.version === "0.3.2" && bridges[0].abort === true) {
      bridges = bridges.map(bridge =>
        [2, 4, 5].includes(bridge.id) && bridge.status === "not_evaluated" &&
        bridge.score === 0 && bridge.scoreLabel === "fail" ? { ...bridge, score: null, scoreLabel: null } : bridge);
    }
    if (bridges !== input.bridges) value = { ...input, bridges };
  }
  validateReport(value);
  return value;
}

export function validateReport(value: unknown): asserts value is ScanResult {
  if (isRecord(value) && value.ok === false) throw new Error("the file contains a failed scan");
  if (!isRecord(value) || value.ok !== true || typeof value.version !== "string" || !value.version ||
      typeof value.scannedOrigin !== "string" || typeof value.incomplete !== "boolean" ||
      typeof value.url !== "string" || typeof value.timestamp !== "string" || !isDuration(value.durationMs) ||
      (value.overallScore === null
        ? value.overallScoreLabel !== null || !value.incomplete
        : !isScore(value.overallScore) || typeof value.overallScoreLabel !== "string" || !SCORE_LABELS.has(value.overallScoreLabel)) ||
      !Array.isArray(value.bridges) || value.bridges.length !== BRIDGE_NAMES.length) {
    throw new Error("expected a five-bridge scan report with version, scannedOrigin and incomplete");
  }
  reportOrigin(value.scannedOrigin);
  if (value.requestContext !== undefined) {
    const ctx = value.requestContext;
    const integer = (n: unknown, min: number): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= min;
    if (!isRecord(ctx) || !integer(ctx.timeoutMs, 1) || ctx.timeoutMs > 2_147_483_647 ||
        (ctx.deadlineMs !== undefined && (!integer(ctx.deadlineMs, 1) || ctx.deadlineMs > 2_147_483_647)) ||
        (ctx.registryLookup !== undefined && typeof ctx.registryLookup !== "boolean") ||
        !integer(ctx.maxConcurrency, 1) || !integer(ctx.maxRequests, 1) || !integer(ctx.started, 0) ||
        !integer(ctx.denied, 0) || ctx.started > ctx.maxRequests || (ctx.denied > 0 || value.overallScore === null) !== value.incomplete ||
        (ctx.denied > 0 && ctx.started !== ctx.maxRequests)) throw new Error("invalid scan request context");
  }
  for (const [index, bridge] of value.bridges.entries()) {
    if (!isRecord(bridge) || typeof bridge.id !== "number" || !Number.isInteger(bridge.id) ||
        bridge.id < 1 || bridge.id > BRIDGE_NAMES.length || bridge.name !== BRIDGE_NAMES[bridge.id - 1] ||
        bridge.id !== index + 1 || (bridge.status !== "evaluated" && bridge.status !== "not_evaluated") ||
        !isDuration(bridge.durationMs) || !Array.isArray(bridge.checks) ||
        ((bridge.score === null) !== (bridge.scoreLabel === null)) ||
        ((bridge.id === 3 || value.overallScore === null) && bridge.score !== null) ||
        (bridge.status === "not_evaluated" && (bridge.score !== null || bridge.checks.length > 0)) ||
        (bridge.score !== null && !isScore(bridge.score)) ||
        (bridge.scoreLabel !== null && (typeof bridge.scoreLabel !== "string" || !SCORE_LABELS.has(bridge.scoreLabel))) ||
        (bridge.abort !== undefined && typeof bridge.abort !== "boolean") ||
        (bridge.abortReason !== undefined && typeof bridge.abortReason !== "string") ||
        (bridge.message !== undefined && typeof bridge.message !== "string")) {
      throw new Error("invalid or duplicate bridge in scan report");
    }
    const checkIds = new Set<string>();
    for (const check of bridge.checks) {
      if (!isRecord(check) || typeof check.id !== "string" || !check.id || checkIds.has(check.id) ||
          typeof check.label !== "string" || typeof check.status !== "string" || !CHECK_STATUSES.has(check.status) ||
          (check.detail !== undefined && typeof check.detail !== "string") ||
          (check.why !== undefined && typeof check.why !== "string") ||
          (check.data !== undefined && !isRecord(check.data))) {
        throw new Error("invalid or duplicate check in " + bridge.name);
      }
      checkIds.add(check.id);
    }
    // Earlier reports have no measurement counts. When present it must agree with the checks it summarizes.
    if (bridge.measurement !== undefined) {
      const expected = checkCoverage(bridge.checks);
      if (bridge.status !== "evaluated" || !isRecord(bridge.measurement) ||
          Object.keys(bridge.measurement).some(key => key !== "measured" && key !== "eligible") ||
          bridge.measurement.measured !== expected.measured || bridge.measurement.eligible !== expected.eligible) {
        throw new Error("invalid measurement in " + bridge.name);
      }
    }
  }
}
