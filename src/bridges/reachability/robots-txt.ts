import type { Check } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";
import { directiveInventory, type DirectiveInventory } from "./crawler-policy.js";
import { parseRobotsTxt, type RobotsTxtResult } from "./robots-parser.js";

export interface RobotsTxtCheckResult {
  check: Check;
  parsed: RobotsTxtResult | null;
}

const DIRECTIVE_PATTERN = /\b(user-agent|disallow|allow)\s*:/i;

/**
 * Fetch and parse robots.txt for the given domain.
 *
 * Returns both the Check result and the parsed data for downstream
 * use by crawler policy evaluation.
 */
export async function checkRobotsTxt(
  origin: string,
  timeout?: number,
): Promise<RobotsTxtCheckResult> {
  const id = "robots_txt";
  const label = "robots.txt";

  const domain = new URL(origin).host;
  const result = await httpGet(origin + "/robots.txt", {
    timeout,
  });

  function observation(check: Check, inventory: DirectiveInventory, parsed: RobotsTxtResult | null = null): RobotsTxtCheckResult {
    return { parsed, check: { ...check, data: { ...check.data, directiveInventory: inventory } } };
  }
  if (!result.ok) {
    if (result.error.kind === "request_budget_exhausted") {
      return observation({ id, label, status: "error", detail: "robots.txt probe skipped: scan request budget exhausted" },
        { coverage: "unavailable" });
    }

    // 404 = no robots.txt
    if (
      result.error.kind === "http_error" &&
      result.error.statusCode === 404
    ) {
      return observation({ id, label, status: "partial", detail: `No robots.txt found at ${domain}` }, { coverage: "absent" });
    }

    // Other errors
    return observation({ id, label, status: "fail", detail: result.error.message }, { coverage: "unavailable" });
  }

  // Success -- validate content type
  const contentType = result.headers["content-type"] ?? "";
  const isTextPlain = contentType.toLowerCase().includes("text/plain");
  const hasDirectives = DIRECTIVE_PATTERN.test(result.body);

  if (!isTextPlain && !hasDirectives) {
    return observation({ id, label, status: "fail", detail: `robots.txt at ${domain} is not a text file (robots.txt is per-origin)` },
      { coverage: "unavailable" });
  }

  // Parse
  const parsed = parseRobotsTxt(result.body);
  const inventory: DirectiveInventory = result.bodyIncomplete || result.status === 206 || result.headers["content-range"] !== undefined
    ? { coverage: "incomplete" } : directiveInventory(parsed);

  if (parsed.ruleCount === 0 && parsed.groups.length === 0) {
    return observation({ id, label, status: "partial", detail: `robots.txt at ${domain} exists but has no rules` }, inventory, parsed);
  }

  return observation({ id, label, status: "pass", detail: `robots.txt at ${domain} found with ${parsed.ruleCount} rules`,
    data: { ruleCount: parsed.ruleCount, sitemaps: parsed.sitemaps } }, inventory, parsed);
}
