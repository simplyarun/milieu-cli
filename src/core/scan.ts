import { redactReport, redactReportText } from "./report-privacy.js";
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

/** Only Reachability and Standards produce evidence for subsequent stages. */
async function runBridges(ctx: ScanContext): Promise<ScanResult["bridges"]> {
  const { signal } = ctx.options;
  function stage(message: string) {
    signal?.throwIfAborted();
    // An observer must not decide the outcome, even if it returns a rejected promise.
    try { Promise.resolve(ctx.options.onProgress?.(message)).catch(() => {}); }
    catch { /* Ignore synchronous observer failures too. */ }
  }

  stage("Bridge 1: Reachability");
  const evaluate = createBridgeRunner(ctx);
  async function run<Id extends BridgeId>(id: Id): Promise<BridgeResult<Id>> {
    try { return await evaluate(id); }
    catch (error) {
      if (id === 1 && !(error instanceof AnalysisLimitError)) throw error;
      return skipped(id, error instanceof Error ? error.message : "Bridge evaluation failed");
    }
  }

  const first = await run(1);
  if (first.abort || first.status === "not_evaluated") {
    const reason = first.status === "not_evaluated" ? "Reachability evidence unavailable" : undefined;
    return [first, skipped(2, reason), skipped(3, reason), skipped(4, reason), skipped(5, reason)];
  }

  stage("Bridge 2: Standards");
  const standards = await run(2);
  if (standards.status === "not_evaluated") {
    const reason = "Standards evidence unavailable";
    return [first, standards, skipped(3, reason), skipped(4, reason), skipped(5, reason)];
  }

  stage("Bridge 3: Separation");
  const separation = await run(3);
  stage("Bridges 4 and 5: Schema and Context");
  const [schema, context] = await Promise.all([run(4), run(5)]);
  return [first, standards, separation, schema, context];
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
  const ctx: ScanContext = { url: baseUrl, domain, baseUrl, options: { ...options, signal }, shared: {} };
  const cancelled = (): ScanOutcome => ({ ok: false, error: { kind: "scan_cancelled",
    message: deadline?.aborted ? "Scan deadline exceeded" : "Scan cancelled" } });

  try {
    return await runWithScanRequestContext(ctx.options, async (): Promise<ScanOutcome> => {
      const bridges = await runBridges(ctx);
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
        : null;
      const overallScoreLabel = overallScore === null ? null : scoreLabel(overallScore);

      const requestContext = getScanRequestStats()!;
      const result: ScanResult = {
        ok: true,
        version: getVersion(), url: baseUrl, scannedOrigin: baseUrl, timestamp,
        durationMs: Math.round(performance.now() - start),
        overallScore, overallScoreLabel,
        incomplete: overallScore === null || requestContext.denied > 0, requestContext,
        bridges,
      };

      return redactReport(result);
    });
  } catch (err) {
    // Bridges are built on a never-throwing HTTP client, so this is a
    // defensive backstop: surface it as a failure outcome, never a throw.
    if (signal?.aborted) return cancelled();
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { kind: "scan_failed", message: redactReportText(message) } };
  }
}
