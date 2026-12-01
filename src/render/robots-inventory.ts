import type { DirectiveInventory } from "../bridges/reachability/crawler-policy.js";
import type { Check } from "../core/types.js";
import { terminalText } from "./terminal-text.js";

/** Supplementary robots directives in the local verbose report. */
export function robotsInventoryLines(check: Check): string[] {
  if (check.id !== "robots_txt") return [];
  const inventory = check.data?.directiveInventory as DirectiveInventory | undefined;
  if (!inventory) return [];
  switch (inventory.coverage) {
    case "absent": return ["No robots file found at this origin (HTTP 404)."];
    case "unavailable": return ["Robots directives unavailable. Verify /robots.txt at the scanned origin and rescan."];
    case "incomplete": return ["Incomplete robots file. Fetch the complete /robots.txt and rescan to verify the directives."];
    case "parsed": {
      if (!Array.isArray(inventory.agents)) return [];
      const lines = ["Declared robots directives by purpose"];
      for (const agent of inventory.agents.slice(0, 6)) {
        if (!agent || typeof agent.token !== "string" || typeof agent.purpose !== "string" ||
            !Array.isArray(agent.rules) || !Number.isSafeInteger(agent.ruleCount)) continue;
        const rules = agent.rules.slice(0, 8).filter(rule => rule && typeof rule.path === "string" &&
          (rule.type === "allow" || rule.type === "disallow")).map(rule =>
          rule.type + " " + terminalText(rule.path.slice(0, 256)) + (rule.clipped ? " [path clipped]" : ""));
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
