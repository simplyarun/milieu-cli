// AI crawler policy evaluation from parsed robots.txt data

import type { Check } from "../../core/types.js";
import type { RobotsTxtResult, RobotsRule, RobotsGroup } from "./robots-parser.js";
import { matchesPath } from "./robots-parser.js";

export const AI_CRAWLERS = [
  { id: "gptbot", name: "GPTBot", userAgent: "gptbot" },
  { id: "claudebot", name: "ClaudeBot", userAgent: "claudebot" },
  { id: "ccbot", name: "CCBot", userAgent: "ccbot" },
  { id: "googlebot", name: "Googlebot", userAgent: "googlebot" },
  { id: "bingbot", name: "Bingbot", userAgent: "bingbot" },
  { id: "perplexitybot", name: "PerplexityBot", userAgent: "perplexitybot" },
] as const;

/**
 * Evaluate per-AI-crawler policy from parsed robots.txt data.
 *
 * @param parsed - Parsed robots.txt result, or null if robots.txt was not found (404)
 * @param unavailable - robots.txt could not be evaluated
 * @returns Array of 6 Check objects, one per AI crawler
 */
export function evaluateCrawlerPolicies(
  parsed: RobotsTxtResult | null,
  unavailable = false,
): Check[] {
  return AI_CRAWLERS.map((crawler) => {
    const id = `crawler_policy_${crawler.id}`;
    const label = `${crawler.name} Policy`;

    if (unavailable) return { id, label, status: "error", detail: "Could not evaluate crawler policy without robots.txt" };

    // No robots.txt (404 case): skip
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
  const disallowRules = rules.filter((r) => r.type === "disallow");
  const allowRules = rules.filter((r) => r.type === "allow");

  // No rules or only empty-path Disallow -> pass
  if (disallowRules.length === 0) {
    return {
      id,
      label,
      status: "pass",
      detail: "Allowed",
      data: { policy: "pass" },
    };
  }

  // Has Disallow: / (root block)?
  const hasRootBlock = disallowRules.some((r) => matchesPath(r.path, "/"));

  if (hasRootBlock && allowRules.length > 0) {
    // Disallow: / with Allow rules -> partial
    return {
      id,
      label,
      status: "partial",
      detail: "Partially restricted",
      data: { policy: "partial" },
    };
  }

  if (hasRootBlock) {
    // Disallow: / with no Allow -> blocked
    return {
      id,
      label,
      status: "fail",
      detail: "Blocked",
      data: { policy: "fail" },
    };
  }

  // Non-root Disallow rules -> partial
  return {
    id,
    label,
    status: "partial",
    detail: "Partially restricted",
    data: { policy: "partial" },
  };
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
  const rules = declarations.slice(0, 8).map(({type, path}) =>
    ({ type, path: path.slice(0, 256), ...(path.length > 256 && { clipped: true }) }));
  return { token, purpose, matchedToken, ruleCount: declarations.length, rules };
}

export function directiveInventory(parsed: RobotsTxtResult): DirectiveInventory {
  return { coverage: "parsed", agents: PURPOSE_TOKENS.map(token => agentDeclarations(parsed, token)) };
}
