import { redactReportText } from "../../core/report-privacy.js";
// AI crawler policy evaluation from parsed robots.txt data

import type { Check } from "../../core/types.js";
import type { RobotsTxtResult, RobotsRule, RobotsGroup } from "./robots-parser.js";
import { isAllowed } from "./robots-parser.js";

// Product tokens checked December 2026. Google-Extended and Applebot-Extended govern use of crawled data.
// https://developers.google.com/crawling/docs/google-extended
// https://support.apple.com/en-ie/119829
export const AI_CRAWLERS = [
  { id: "gptbot", name: "GPTBot", userAgent: "gptbot" },
  { id: "claudebot", name: "ClaudeBot", userAgent: "claudebot" },
  { id: "ccbot", name: "CCBot", userAgent: "ccbot" },
  { id: "google_extended", name: "Google-Extended", userAgent: "google-extended" },
  { id: "applebot_extended", name: "Applebot-Extended", userAgent: "applebot-extended" },
  { id: "perplexitybot", name: "PerplexityBot", userAgent: "perplexitybot" },
] as const;

/**
 * Evaluate per-AI-crawler policy from parsed robots.txt data.
 *
 * @param parsed - Parsed robots.txt result, or null if robots.txt was unavailable or absent
 * @param coverage - whether a complete policy file was observed
 * @returns Array of 6 Check objects, one per AI crawler
 */
export function evaluateCrawlerPolicies(
  parsed: RobotsTxtResult | null,
  coverage: DirectiveInventory["coverage"] = parsed ? "parsed" : "absent",
): Check[] {
  return AI_CRAWLERS.map((crawler) => {
    const id = `crawler_policy_${crawler.id}`;
    const label = `${crawler.name} Policy`;

    if (coverage === "unavailable" || coverage === "incomplete") return { id, label, status: "error", detail: "Could not evaluate crawler policy without a complete robots.txt" };

    // No published file: exclude this policy from scoring.
    if (parsed === null) {
      return {
        id,
        label,
        status: "pass" as const,
        detail: "No robots.txt found",
        data: { policy: "skip" },
      };
    }

    // Find group matching this crawler
    const rules = matchingGroups(parsed, crawler.userAgent).flatMap(group => group.rules).filter(rule => rule.path !== "");

    if (!rules.length) {
      // No matching group at all -> allowed
      return {
        id,
        label,
        status: "pass" as const,
        detail: "Allowed",
        data: { policy: "pass" },
      };
    }

    // Evaluate policy from the group's rules
    return evaluateGroupPolicy(rules, id, label);
  });
}

/**
 * Find the most specific matching group for a crawler.
 * Prefer crawler-specific group over * group (RFC 9309).
 */
function matchingGroups(parsed: RobotsTxtResult, userAgent: string): RobotsGroup[] {
  const specific = parsed.groups.filter((group) => group.userAgents.includes(userAgent));
  return specific.length ? specific : parsed.groups.filter(group => group.userAgents.includes("*"));
}

/**
 * Evaluate a crawler's policy from its matching group's rules.
 */
function evaluateGroupPolicy(
  rules: RobotsRule[],
  id: string,
  label: string,
): Check {
  // Equivalent rules resolve to Allow, independent of group and source order.
  const allowedPatterns = new Set(rules.filter(r => r.type === "allow").map(r => r.path));
  const restrictions = rules.filter(r => r.type === "disallow" && !allowedPatterns.has(r.path));
  const blanketBlock = restrictions.some(r => /^\/\**$/.test(r.path) || r.path === "*");
  const rootAllowed = isAllowed(rules, "/");
  const status = !restrictions.length ? "pass" :
    blanketBlock && !rootAllowed && !allowedPatterns.size ? "fail" : "partial";
  const detail = { pass: "Allowed", partial: "Partially restricted", fail: "Blocked" }[status];
  return { id, label, status, detail, data: { policy: status, rootAllowed } };
}

/** Supplementary declarations, independent of the six scored crawler policies. */
const PURPOSE_TOKENS = [
  ["ChatGPT-User", "user-directed"], ["Claude-User", "user-directed"],
  ["OAI-SearchBot", "search"], ["Claude-SearchBot", "search"],
  ["GPTBot", "training"], ["ClaudeBot", "training"],
] as const;

export type DirectiveInventory =
  | { coverage: "absent" | "unavailable" | "incomplete" }
  | { coverage: "parsed"; agents: ReturnType<typeof agentDeclarations>[] };

function agentDeclarations(parsed: RobotsTxtResult, [token, purpose]: typeof PURPOSE_TOKENS[number]) {
  const key = token.toLowerCase();
  const groups = matchingGroups(parsed, key);
  const matchedToken = !groups.length ? null : groups[0].userAgents.includes(key) ? token : "*";
  const declarations = groups.flatMap(group => group.rules).filter(rule => rule.path !== "");
  const rules = declarations.slice(0, 8).map(({ type, path }) => {
    const visible = redactReportText(path).slice(0, 256);
    // A query-specific rule must not be displayed as an unrestricted path match.
    return { type, path: visible, ...(visible !== path && { clipped: true }) };
  });
  return { token, purpose, matchedToken, ruleCount: declarations.length, rules };
}

export function directiveInventory(parsed: RobotsTxtResult): DirectiveInventory {
  return { coverage: "parsed", agents: PURPOSE_TOKENS.map(token => agentDeclarations(parsed, token)) };
}
