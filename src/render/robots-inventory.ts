import { isRecord } from "../utils/record.js";
import type { Check } from "../core/types.js";
import { terminalText } from "./terminal-text.js";

const MAX_AGENTS = 6;
const MAX_RULES = 8;
const MAX_PATH_CHARS = 256;

/** Supplementary robots directives in the local verbose report. */
export function robotsInventoryLines(check: Check): string[] {
  if (check.id !== "robots_txt") return [];
  const inventory = check.data?.directiveInventory;
  if (!isRecord(inventory)) return [];
  switch (inventory.coverage) {
    case "absent": return ["No robots file available at this origin" + (typeof check.data?.statusCode === "number" ? " (HTTP " + check.data.statusCode + ")." : ".")];
    case "unavailable": return ["Robots directives unavailable. Verify /robots.txt at the scanned origin and rescan."];
    case "incomplete": return ["Incomplete robots file. Fetch the complete /robots.txt and rescan to verify the directives."];
    case "parsed": {
      if (!Array.isArray(inventory.agents)) return [];
      const lines = ["Declared robots directives by purpose"];
      for (const agent of inventory.agents.slice(0, MAX_AGENTS)) {
        if (!isRecord(agent) || typeof agent.token !== "string" || typeof agent.purpose !== "string" ||
            !Array.isArray(agent.rules) || typeof agent.ruleCount !== "number" || !Number.isSafeInteger(agent.ruleCount) || agent.ruleCount < 0) continue;
        const rules = agent.rules.slice(0, MAX_RULES).flatMap((rule: unknown) =>
          isRecord(rule) && typeof rule.path === "string" && (rule.type === "allow" || rule.type === "disallow") ?
            [rule.type + " " + terminalText(rule.path.slice(0, MAX_PATH_CHARS)) + (rule.clipped === true ? " [path clipped]" : "")] : []);
        const omitted = agent.ruleCount - rules.length;
        if (omitted > 0) rules.push(omitted + " additional directives");
        const source = agent.matchedToken === "*" ? " (wildcard group)" : "";
        lines.push(terminalText(agent.purpose) + " · " + terminalText(agent.token) + source + ": " + (rules.join(", ") || "no applicable directives"));
      }
      lines.push("Actual access depends on the fetcher and serving infrastructure.");
      return lines;
    }
    default: return [];
  }
}
