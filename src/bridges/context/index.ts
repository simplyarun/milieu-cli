import { scoreChecks } from "../../core/scoring.js";
import type { BridgeResult, Check, ScanContext } from "../../core/types.js";
import { incompleteHomepage, unmeasured } from "../standards/probe-evidence.js";
import { checkRateLimitHeaders } from "./rate-limits.js";
import type { ProbeCache } from "./probe.js";
import { checkAuthClarity } from "./auth-clarity.js";
import { checkAuthLegibility } from "./auth-legibility.js";
import { checkTosUrl, checkContactInfo } from "./tos-contact.js";
import { checkVersioningSignal } from "./versioning.js";
import { checkAgentsJson } from "./agents-json.js";

const CHECK_WEIGHTS: Record<string, number> = {
  context_rate_limit_headers: 3,
  context_auth_clarity: 3,
  context_auth_legibility: 3,
  context_tos_url: 2,
  context_versioning_signal: 2,
  context_contact_info: 1,
  context_agents_json: 2,
};

export async function runContextBridge(ctx: ScanContext): Promise<BridgeResult<5>> {
  const start = performance.now();
  const hasSpec = ctx.shared.openApiDetected === true && ctx.shared.openApiSpec != null;
  const spec = hasSpec ? ctx.shared.openApiSpec ?? undefined : undefined;
  const llmsTxtBody = ctx.shared.llmsTxtBody ?? null;
  const pageBody = ctx.shared.pageBody ?? null;

  const cache: ProbeCache = new Map();
  const [rate, authLegibilityCheck, agentsJsonCheck] = await Promise.all([
    checkRateLimitHeaders(ctx, cache), checkAuthLegibility(ctx, cache), checkAgentsJson(ctx.baseUrl, ctx.options.timeout),
  ]);

  // Synchronous checks
  const authClarityCheck = checkAuthClarity(spec);
  const documentUrl = ctx.shared.openApiCheck?.data?.documentUrl;
  const tosCheck = checkTosUrl(spec, llmsTxtBody, pageBody, ctx.shared.pageUrl ?? ctx.baseUrl, {
    siteUrl: ctx.baseUrl, documentUrl: typeof documentUrl === "string" ? documentUrl : undefined,
    pageTermsUrl: ctx.shared.pageTermsUrl,
  });
  const versioningCheck = checkVersioningSignal(spec, rate.headers);
  const contactCheck = checkContactInfo(spec, ctx.shared.securityTxtContact ?? null);

  const unreadContract = !hasSpec && !!(ctx.shared.openApiDiscoveryIncomplete || ctx.shared.openApiDetected);
  const unreadIndex = ctx.shared.rootLlmsResponse && unmeasured(ctx.shared.rootLlmsResponse);
  const evidence = (check: Check, unavailable: boolean): Check => unavailable && check.status === "fail"
    ? { id: check.id, label: check.label, status: "error", detail: "One or more sources for this check could not be fully inspected." }
    : check;
  const checks: Check[] = [
    rate.check, evidence(authClarityCheck, unreadContract), authLegibilityCheck,
    evidence(tosCheck, unreadContract || incompleteHomepage(ctx.shared) || !!unreadIndex),
    evidence(versioningCheck, unreadContract),
    evidence(contactCheck, unreadContract || !!ctx.shared.securityTxtIncomplete), agentsJsonCheck,
  ];

  const { score, scoreLabel } = scoreChecks(checks, CHECK_WEIGHTS, 60, 30);

  return {
    id: 5, name: "Context", status: "evaluated", score, scoreLabel, checks,
    durationMs: Math.round(performance.now() - start),
  };
}
