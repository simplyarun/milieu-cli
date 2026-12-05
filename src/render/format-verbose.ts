import type { Check } from "../core/types.js";
import { oauthObservationLines } from "./oauth-observations.js";
import { robotsInventoryLines } from "./robots-inventory.js";
import { discoveryGuidance } from "./discovery-guidance.js";
import { statusSymbol } from "./symbols.js";
import { dim } from "./colors.js";
import { terminalText } from "./terminal-text.js";

export function formatVerboseChecks(checks: Check[], explainAll = false): string {
  return checks
    .map((check) => {
      const symbol = statusSymbol(check.status);
      const detail = check.detail ? dim(` (${terminalText(check.detail)})`) : "";
      const why = check.why && (explainAll || check.status !== "pass") ? `\n      ${dim(terminalText(check.why))}` : "";
      const observations = [...robotsInventoryLines(check), ...oauthObservationLines(check), ...discoveryGuidance(check)];
      return [`    ${symbol} ${terminalText(check.label)}${detail}${why}`,
        ...observations.map(line => "      " + dim(terminalText(line)))].join("\n");
    })
    .join("\n");
}
