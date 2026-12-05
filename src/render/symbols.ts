import type { CheckStatus } from "../core/types.js";
import { dim, green, red, yellow } from "./colors.js";

/** Pipes retain UTF-8. The Linux console and older Windows consoles have limited glyph sets. */
export function asciiTerminal(): boolean {
  if (process.env.TERM === "linux") return true;
  if (!process.stdout.isTTY) return false;
  return process.env.TERM === "dumb" ||
    (process.platform === "win32" && !process.env.WT_SESSION && !process.env.TERM_PROGRAM && !process.env.TERM);
}

export function statusSymbol(status: CheckStatus): string {
  const ascii = asciiTerminal();
  switch (status) {
    case "pass": return green(ascii ? "+" : "✔");
    case "partial": return yellow(ascii ? "!" : "⚠");
    case "fail": return red(ascii ? "x" : "✘");
    case "error": return dim("? unmeasured");
  }
}
