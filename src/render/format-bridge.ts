import { stripVTControlCharacters } from "node:util";
import type { BridgeId, BridgeResult } from "../core/types.js";
import { checkCoverage } from "../core/scoring.js";
import { cyan, dim, bold } from "./colors.js";
import { progressBar } from "./progress-bar.js";
import { terminalText } from "./terminal-text.js";

const BRIDGE_QUESTIONS: Record<BridgeId, string> = {
  1: "Is my product surface accessible to AI agents?",
  2: "Does my product surface publish machine-readable standards?",
  3: "Does my product surface expose API infrastructure?",
  4: "Can agents use the APIs correctly?",
  5: "Can agents trust and leverage the context?",
};

function bridgeLabel(bridge: BridgeResult): string {
  return `${bridge.name}: ${BRIDGE_QUESTIONS[bridge.id]}`;
}

// The optional second argument is retained for callers of the render module.
export function formatBridge(bridge: BridgeResult, _verbose?: boolean): string {
  if (bridge.status === "not_evaluated") {
    const reason = bridge.message ? " · " + terminalText(bridge.message) : "";
    return `  ${bold(bridgeLabel(bridge))}  ${dim("Skipped" + reason)}`;
  }
  const { measured, eligible } = checkCoverage(bridge.checks);
  const coverage = measured < eligible ? dim(` · ${measured} of ${eligible} checks measured`) : "";
  if (bridge.id === 3) {
    const summary = terminalText(bridge.message ?? "Integration evidence unavailable");
    return `  ${bold(bridgeLabel(bridge))}  ${cyan(summary)}  ${dim(`(${bridge.durationMs}ms)`)}${coverage}`;
  }
  if (bridge.score === null) return `  ${bold(bridgeLabel(bridge))}  ${dim("Unmeasured")}${coverage}`;
  return formatScoredBridge(bridge, bridge.score, coverage);
}

function formatScoredBridge(bridge: BridgeResult, score: number, coverage: string): string {
  const bar = progressBar(score, bridge.scoreLabel ?? undefined);
  const label = bridgeLabel(bridge);
  const timing = dim(`(${bridge.durationMs}ms)`);
  const columns = process.stdout.isTTY ? process.stdout.columns : undefined;
  const summary = `${bar}  ${score}  ${timing}${coverage}`;
  const lineWidth = 4 + label.length + stripVTControlCharacters(summary).length;
  const separator = columns && columns < lineWidth ? "\n    " : "  ";
  return `  ${bold(label)}${separator}${summary}`;
}
