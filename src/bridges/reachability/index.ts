import { unmeasured } from "../evidence.js";
import { BRIDGES, type BridgeResult, type Check, type ScanContext } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";
import { checkHttps } from "./https-check.js";
import { checkHttpStatus, transportFailureAt } from "./http-status.js";
import { checkRobotsTxt } from "./robots-txt.js";
import { evaluateCrawlerPolicies } from "./crawler-policy.js";
import { checkMetaRobots, checkXRobotsTag } from "./meta-robots.js";
import { HTML_LIMIT_DETAIL, inspectableHtml } from "../../utils/html.js";

import { checkCoverage, scoreChecks } from "../../core/scoring.js";

/**
 * Run Bridge 1: Reachability.
 *
 * Makes 3 HTTP calls:
 *   1. HEAD https://<domain> (HTTPS availability)
 *   2. GET  <baseUrl> (page content for meta robots)
 *   3. GET  <baseUrl>/robots.txt (robots.txt fetch)
 *
 * An abort preserves diagnostic checks without grading the product.
 */
export async function runReachabilityBridge(
  ctx: ScanContext,
): Promise<BridgeResult<1>> {
  const start = performance.now();

  function aborted(reason: string, checks: Check[]): BridgeResult<1> {
    return {
      ...BRIDGES[1], status: "evaluated", score: null, scoreLabel: null, checks,
      durationMs: Math.round(performance.now() - start), abort: true, abortReason: reason,
    };
  }

  // 1. HTTPS check (HEAD request)
  const origin = new URL(ctx.baseUrl);
  const httpsResult = await checkHttps(origin.host, ctx.options.timeout);

  // Abort on fatal HTTPS errors
  // An HTTP-only origin can still be scanned after a failed TLS handshake.
  if (httpsResult.abortReason && (origin.protocol === "https:" ||
      httpsResult.abortReason === "ssrf_blocked" || httpsResult.abortReason === "dns")) {
    return aborted(httpsResult.abortReason, [httpsResult.check]);
  }

  // 2. Page GET (uses normalized baseUrl)
  const [fetchedPage, robotsResult] = await Promise.all([
    httpGet(ctx.baseUrl, { timeout: ctx.options.timeout }),
    checkRobotsTxt(ctx.baseUrl, ctx.options.timeout),
  ]);
  const pageResponse = inspectableHtml(fetchedPage);
  const overLimit = pageResponse !== fetchedPage;

  // Store page body for Bridge 2 (JSON-LD, Schema.org extraction)
  if (pageResponse.ok) {
    ctx.shared.pageBody = pageResponse.body;
    ctx.shared.pageUrl = pageResponse.url;
    ctx.shared.pageResponse = pageResponse;
    ctx.shared.pageHeaders = pageResponse.headers;
    if (overLimit) ctx.shared.pageOverHtmlLimit = true;
  }

  // 3. HTTP status check (no HTTP call -- the transfer itself was complete even when inspection is withheld)
  const httpStatusCheck = checkHttpStatus(fetchedPage);

  // Store sitemap URLs for Bridge 2 consumption
  ctx.shared.robotsSitemaps = robotsResult.parsed?.sitemaps ?? [];
  // An unmeasured robots.txt was cut or never read, so it may declare a sitemap this list lacks.
  if (robotsResult.parsed?.sitemapsCut || robotsResult.check.status === "error") ctx.shared.robotsSitemapsCut = true;

  // 5. Crawler policies (uses parsed robots.txt data)
  const crawlerChecks = evaluateCrawlerPolicies(
    robotsResult.parsed,
    robotsResult.coverage,
  );

  // 6. Meta robots (uses page response)
  let metaRobotsCheck: Check;
  let xRobotsCheck: Check;

  if (pageResponse.ok) {
    const incomplete = unmeasured(pageResponse);
    metaRobotsCheck = incomplete
      ? { id: "meta_robots", label: "Meta Robots Tags", status: "error",
        detail: overLimit ? "Homepage " + HTML_LIMIT_DETAIL : "Homepage body could not be fully inspected" }
      : checkMetaRobots(pageResponse.body);
    xRobotsCheck = checkXRobotsTag(pageResponse.headers);
  } else {
    const detail = `Page could not be evaluated: ${pageResponse.error.message}`;
    metaRobotsCheck = { id: "meta_robots", label: "Meta Robots Tags", status: "error", detail };
    xRobotsCheck = { id: "x_robots_tag", label: "X-Robots-Tag Header", status: "error", detail };
  }

  // 7. Collect all checks
  const checks: Check[] = [
    httpsResult.check,
    httpStatusCheck,
    robotsResult.check,
    ...crawlerChecks,
    metaRobotsCheck,
    xRobotsCheck,
  ];

  // On an HTTP scan the separate HTTPS probe cannot prove that the HTTP origin answered.
  const pageFailure = transportFailureAt(pageResponse, ctx.baseUrl);
  if (pageFailure && robotsResult.transportFailure && (origin.protocol === "http:" || httpsResult.transportFailure)) {
    const reason = robotsResult.transportFailure === "ssrf_blocked" ? "ssrf_blocked" : pageFailure;
    return aborted(reason, checks);
  }

  // 8. Calculate score
  const { score, scoreLabel } = scoreChecks(checks);
  const { measured, eligible } = checkCoverage(checks);

  return {
    ...BRIDGES[1],
    status: "evaluated",
    score,
    scoreLabel,
    checks,
    ...(measured < eligible && { message: `${measured} of ${eligible} eligible checks measured` }),
    durationMs: Math.round(performance.now() - start),
  };
}
