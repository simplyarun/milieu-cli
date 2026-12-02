import { asciiTerminal } from "./symbols.js";
import { scoreLabel } from "../core/scoring.js";
import { green, yellow, red } from "./colors.js";

/**
 * Render a 12-character progress bar for a scored bridge.
 * Score 0-100 maps to 0-12 filled characters.
 *
 * Uses Unicode block characters:
 * - U+2588 (full block) for filled
 * - U+2591 (light shade) for empty
 */
export function progressBar(score: number, label = scoreLabel(Number.isFinite(score) ? score : 0)): string {
  const width = 12;
  const filled = Number.isFinite(score) ? Math.round(Math.max(0, Math.min(100, score)) * width / 100) : 0;
  const empty = width - filled;
  const ascii = asciiTerminal();
  const bar = (ascii ? "#" : "█").repeat(filled) + (ascii ? "-" : "░").repeat(empty);

  if (label === "pass") return green(bar);
  if (label === "partial") return yellow(bar);
  return red(bar);
}
