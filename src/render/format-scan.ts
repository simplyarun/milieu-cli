import type { ScanResult } from "../core/types.js";
import { normalizeUrl } from "../utils/url.js";
import { green, yellow, red, bold, dim } from "./colors.js";
import { asciiTerminal } from "./symbols.js";
import { formatBridge } from "./format-bridge.js";
import { formatVerboseChecks } from "./format-verbose.js";
import { terminalText } from "./terminal-text.js";

function formatTimestamp(isoTimestamp: string): string {
  const d = new Date(isoTimestamp);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function formatTotalTime(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function scoreColorFn(
  label: "pass" | "partial" | "fail",
): (text: string) => string {
  if (label === "pass") return green;
  if (label === "partial") return yellow;
  return red;
}

export function formatScanOutput(
  result: ScanResult,
  verbose: boolean,
  explainAll = false,
): string {
  const lines: string[] = [];

  // Header
  const domain = result.url.trim().replace(/^https?:\/\//i, "").replace(/\/$/, "");
  lines.push(bold(`Milieu Scan: ${terminalText(domain)}`));
  lines.push(dim(`Scanned: ${formatTimestamp(result.timestamp)}`));
  const normalized = normalizeUrl(result.url);
  const target = normalized.ok ? new URL(normalized.href) : null;
  if (target && (target.pathname !== "/" || target.search)) {
    lines.push(dim(`Scanned origin: ${terminalText(result.scannedOrigin)} (paths and query strings do not narrow the scan)`));
  }
  lines.push("");

  // Bridges
  for (const bridge of result.bridges) {
    lines.push(formatBridge(bridge));
    if (verbose && bridge.checks.length > 0) {
      lines.push(formatVerboseChecks(bridge.checks, explainAll));
    }
  }

  lines.push("");

  if (result.overallScore === null || result.overallScoreLabel === null) {
    lines.push(bold("Scan incomplete. No overall score is available."));
  } else {
    const colorize = scoreColorFn(result.overallScoreLabel);
    const scoredBridges = result.bridges.filter(b => b.id !== 3);
    const scoredCount = scoredBridges.filter(b => b.score !== null).length;
    lines.push(bold(`Overall Score: ${colorize(String(result.overallScore))} (${result.overallScoreLabel}) · ${scoredCount} of ${scoredBridges.length} bridges scored`));
  }

  if (result.requestContext ? result.requestContext.denied > 0 : result.incomplete && result.overallScore !== null) {
    lines.push(yellow((asciiTerminal() ? "! " : "⚠ ") + "Scan incomplete: request budget exhausted — some checks were skipped, not failed. Raise --max-requests to cover the full scan."));
  }

  // Total time
  lines.push(dim(`Total: ${formatTotalTime(result.durationMs)}`));

  return lines.join("\n");
}
