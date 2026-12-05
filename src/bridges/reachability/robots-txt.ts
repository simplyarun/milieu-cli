import { mediaType } from "../../utils/http-types.js";
import type { Check, HttpErrorKind } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";
import { transportFailureAt } from "./http-status.js";
import { directiveInventory, type DirectiveInventory } from "./crawler-policy.js";
import { parseRobotsTxt, type RobotsTxtResult } from "./robots-parser.js";

export interface RobotsTxtCheckResult {
  check: Check;
  parsed: RobotsTxtResult | null;
  coverage: DirectiveInventory["coverage"];
  transportFailure?: HttpErrorKind;
}

const DIRECTIVE_PATTERN = /^[ \t]*(?:user-agent|disallow|allow|sitemap)[ \t]*:/im;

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
  const url = origin + "/robots.txt";
  const result = await httpGet(url, {
    timeout, maxBodyBytes: 500 * 1024,
  });

  function observation(check: Check, inventory: DirectiveInventory, parsed: RobotsTxtResult | null = null): RobotsTxtCheckResult {
    return { parsed, coverage: inventory.coverage, check: { ...check, data: { ...check.data, directiveInventory: inventory } } };
  }
  if (!result.ok) {
    if (result.error.kind === "request_budget_exhausted") {
      return observation({ id, label, status: "error", detail: "robots.txt probe skipped: scan request budget exhausted" },
        { coverage: "unavailable" });
    }

    const status = result.error.statusCode;
    // RFC 9309 permits crawling when robots.txt returns 4xx.
    if (
      result.error.kind === "http_error" &&
      status !== undefined && status >= 400 && status < 500
    ) {
      return observation({ id, label, status: "partial", detail: `No robots.txt found at ${domain} (HTTP ${status})`, data: { statusCode: status } }, { coverage: "absent" });
    }

    // Other errors
    return { ...observation({ id, label, status: "error", detail: result.error.message }, { coverage: "unavailable" }),
      transportFailure: transportFailureAt(result, url) };
  }

  // Success -- validate content type
  const isTextPlain = mediaType(result.headers) === "text/plain";
  const onlyComments = result.body.split(/[\r\n]/).every(line => !line.trim() || line.trimStart().startsWith("#"));
  const hasDirectives = DIRECTIVE_PATTERN.test(result.body);

  if (result.body.trimStart().startsWith("<") || !(hasDirectives || (isTextPlain && onlyComments))) {
    return observation({ id, label, status: "fail", detail: `robots.txt at ${domain} is not a text file (robots.txt is per-origin)` },
      { coverage: "unavailable" });
  }

  // Parse
  const parsed = parseRobotsTxt(result.body, result.url);
  const inventory: DirectiveInventory = result.bodyIncomplete || result.status === 206 || result.headers["content-range"] !== undefined
    ? { coverage: "incomplete" } : directiveInventory(parsed);

  if (inventory.coverage === "incomplete") {
    return observation({ id, label, status: "error", detail: `Only part of robots.txt at ${domain} was available` }, inventory);
  }

  if (parsed.ruleCount === 0 && parsed.groups.length === 0) {
    return observation({ id, label, status: "partial", detail: `robots.txt at ${domain} exists but has no rules` }, inventory, parsed);
  }

  // A clipped URL names a different sitemap, so an over-long one is counted but not stored.
  const sitemaps = parsed.sitemaps.filter(href => href.length <= 2048).slice(0, 32);
  return observation({ id, label, status: "pass", detail: `robots.txt at ${domain} found with ${parsed.ruleCount} rules`,
    data: { ruleCount: parsed.ruleCount, sitemaps, sitemapsTotal: parsed.sitemapsTotal,
      ...(sitemaps.length < parsed.sitemapsTotal && { sitemapsTruncated: true }) } }, inventory, parsed);
}
