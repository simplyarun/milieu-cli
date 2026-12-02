import { checkCoverage, scoreLabel } from "./scoring.js";
import { BRIDGES } from "./types.js";
import type { ScanResult, ScanOutcome, ScanContext, ScanOptions, BridgeId, BridgeResult } from "./types.js";
import { normalizeUrl } from "../utils/index.js";
import { createBridgeRunner } from "./bridge-session.js";
import { AnalysisLimitError } from "../utils/analysis-worker.js";
import { getVersion } from "./version.js";
import { resolveExplanation } from "./explanations.js";
import { validateScanOptions } from "./scan-options.js";
import { runWithScanRequestContext, getScanRequestStats } from "../utils/http-client.js";

function skipped<Id extends BridgeId>(id: Id, message?: string): BridgeResult<Id> {
  return { ...BRIDGES[id], status: "not_evaluated", score: null,
    scoreLabel: null, checks: [], durationMs: 0, ...(message && { message }) };
}

async function runBridge<Id extends BridgeId>(id: Id, run: () => Promise<BridgeResult<Id>>): Promise<BridgeResult<Id>> {
  try { return await run(); }
  catch (error) { return skipped(id, error instanceof Error ? error.message : "Bridge evaluation failed"); }
}

export async function scan(url: string, options: ScanOptions = {}): Promise<ScanOutcome> {
  const start = performance.now();
  const timestamp = new Date().toISOString();
  const normalized = normalizeUrl(url);
  if (!normalized.ok) {
    return { ok: false, error: { kind: "invalid_url", message: normalized.error } };
  }
  const optionError = validateScanOptions(options);
  if (optionError) return { ok: false, error: { kind: "invalid_options", message: optionError } };
  const { domain, baseUrl } = normalized;

  const deadline = options.deadlineMs === undefined ? undefined : AbortSignal.timeout(options.deadlineMs);
  const signal = deadline && options.signal ? AbortSignal.any([deadline, options.signal]) : deadline ?? options.signal;
  const ctx: ScanContext = { url, domain, baseUrl, options: { ...options, signal }, shared: {} };
  // An observer must not decide the outcome, and a silent library has no channel to report its failure.
  const progress = (stage: string) => {
    try {
      Promise.resolve(options.onProgress?.(stage)).catch(() => {});
    } catch {
      // Ignored, as above.
    }
  };
  const cancelled = (): ScanOutcome => ({ ok: false, error: { kind: "scan_cancelled",
    message: deadline?.aborted ? "Scan deadline exceeded" : "Scan cancelled" } });

  try {
    return await runWithScanRequestContext(ctx.options, async (): Promise<ScanOutcome> => {
      if (signal?.aborted) return cancelled();
      progress("Bridge 1: Reachability");
      const evaluate = createBridgeRunner(ctx);
      const first = await evaluate(1).catch((error: unknown) => {
        if (error instanceof AnalysisLimitError) return skipped(1, error.message);
        throw error;
      });
      const bridges: ScanResult["bridges"] = [first, skipped(2), skipped(3), skipped(4), skipped(5)];
      if (!first.abort && first.status === "evaluated") {
        if (signal?.aborted) return cancelled();
        progress("Bridge 2: Standards");
        bridges[1] = await runBridge(2, () => evaluate(2));
        if (bridges[1].status === "evaluated") {
          if (signal?.aborted) return cancelled();
          progress("Bridge 3: Separation");
          bridges[2] = await runBridge(3, () => evaluate(3));
          if (signal?.aborted) return cancelled();
          progress("Bridges 4 and 5: Schema and Context");
          [bridges[3], bridges[4]] = await Promise.all([
            runBridge(4, () => evaluate(4)), runBridge(5, () => evaluate(5)),
          ]);
        } else {
          for (const id of [3, 4, 5] as const) bridges[id - 1] = skipped(id, "Standards evidence unavailable");
        }
      }
      if (first.status === "not_evaluated") {
        for (const bridge of bridges.slice(1)) bridge.message = "Reachability evidence unavailable";
      }
      if (signal?.aborted) return cancelled();
      for (const bridge of bridges) {
        if (bridge.status === "evaluated") bridge.measurement = checkCoverage(bridge.checks);
        for (const check of bridge.checks) {
          check.why ??= resolveExplanation(check.id, check.status);
        }
      }
      const scoredBridges = bridges.filter(
        (b): b is BridgeResult & { score: number } => b.score !== null,
      );
      const overallScore = scoredBridges.length > 0
        ? Math.round(scoredBridges.reduce((sum, b) => sum + b.score, 0) / scoredBridges.length)
        : 0;
      const overallScoreLabel = scoreLabel(overallScore);

      const requestContext = getScanRequestStats()!;
      const result: ScanResult = {
        ok: true,
        version: getVersion(), url, scannedOrigin: baseUrl, timestamp,
        durationMs: Math.round(performance.now() - start),
        overallScore, overallScoreLabel,
        incomplete: requestContext.denied > 0, requestContext,
        bridges,
      };

      return result;
    });
  } catch (err) {
    // Bridges are built on a never-throwing HTTP client, so this is a
    // defensive backstop: surface it as a failure outcome, never a throw.
    if (signal?.aborted) return cancelled();
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: "scan_failed", message } };
  }
}
