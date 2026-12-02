import { scoreChecks } from "../../core/scoring.js";
import type { BridgeResult, Check, ScanContext } from "../../core/types.js";
import { incompleteHomepage } from "./probe-evidence.js";
import { checkOpenApi, withRegistry } from "./openapi.js";
import { checkLlmsTxt, checkLlmsFullTxt } from "./llms-txt.js";
import { checkMcpEndpoint, MCP_PATH } from "./mcp.js";
import { HTML_LIMIT_DETAIL, htmlElements } from "../../utils/html.js";
import { checkJsonLd, extractJsonLdBlocks } from "./json-ld.js";
import { checkSchemaOrg } from "./schema-org.js";
import { checkSecurityTxt } from "./well-known.js";
import { checkGraphql } from "./graphql.js";
import { checkSitemap } from "./sitemap.js";
import { checkMarkdownNegotiation } from "./markdown-negotiation.js";
import { checkA2aAgentCard } from "./a2a-agent-card.js";
import { httpGet } from "../../utils/http-client.js";

/**
 * Check weights by adoption maturity.
 * Core standards (widely adopted, high agent value) = 2
 * Emerging standards (bleeding-edge, <5% adoption) = 1
 */
const CHECK_WEIGHTS: Record<string, number> = {
  // Core standards (weight 2)
  openapi_spec: 2,
  sitemap: 2,
  llms_txt: 2,
  security_txt: 2,
  json_ld: 2,
  schema_org: 2,
  // Emerging standards (weight 1)
  graphql_endpoint: 1,
  markdown_negotiation: 1,
  llms_full_txt: 1,
  // MCP discovery (mcp_endpoint) is the single scored signal for /.well-known/mcp.json.
  mcp_endpoint: 1,
  standards_a2a_agent_card: 1,
};

export async function runStandardsBridge(ctx: ScanContext): Promise<BridgeResult<2>> {
  const start = performance.now();
  const pageBody = ctx.shared.pageBody ?? "";
  const robotsSitemaps = ctx.shared.robotsSitemaps ?? [];

  const { baseUrl, options: { timeout, registryLookup } } = ctx;
  const sitemap = checkSitemap(baseUrl, robotsSitemaps, timeout);
  const llms = checkLlmsTxt(baseUrl, timeout);
  const declaration = httpGet(new URL(MCP_PATH, baseUrl).href, { timeout, headers: { Accept: "application/json" } });
  const [sitemapResult, markdownResult, llmsTxtResult, llmsFullTxtCheck, securityTxtResult, a2aAgentCardCheck,
    localOpenApi, graphqlResult, mcpResult] = await Promise.all([
    sitemap, checkMarkdownNegotiation(baseUrl, timeout), llms, checkLlmsFullTxt(baseUrl, timeout),
    checkSecurityTxt(baseUrl, timeout), checkA2aAgentCard(baseUrl, timeout),
    sitemap.then(result => checkOpenApi(baseUrl, timeout, result.apiRelevantUrls, false, ctx.shared.pageResponse)),
    checkGraphql(baseUrl, timeout), Promise.all([llms, declaration]).then(([index, response]) =>
      checkMcpEndpoint(baseUrl, timeout, pageBody, index.body ?? undefined, response)),
  ]);

  const openApiResult = !localOpenApi.detected && registryLookup !== false
    ? await withRegistry(localOpenApi, baseUrl, timeout) : localOpenApi;

  // Synchronous HTML-based checks
  const elements = [...htmlElements(pageBody)];
  const jsonLdCheck = checkJsonLd(extractJsonLdBlocks(elements));
  const schemaOrgCheck = checkSchemaOrg(elements, jsonLdCheck);

  // Store results for downstream bridges
  ctx.shared.openApiCheck = openApiResult.check;
  ctx.shared.graphqlCheck = graphqlResult.check;
  ctx.shared.openApiDocumentUrls = openApiResult.verifiedDocumentUrls ?? [];
  ctx.shared.openApiDetected = openApiResult.detected;
  ctx.shared.openApiSpec = openApiResult.parsedSpec ?? null;
  ctx.shared.openApiDiscoveryIncomplete = openApiResult.check.status === "error";
  ctx.shared.openApiHasWebhooks = openApiResult.hasWebhooks;
  ctx.shared.openApiHasCallbacks = openApiResult.hasCallbacks;
  ctx.shared.graphqlDetected = graphqlResult.detected;
  ctx.shared.llmsTxtBody = llmsTxtResult.body;
  ctx.shared.rootLlmsResponse = llmsTxtResult.response;
  ctx.shared.securityTxtBody = securityTxtResult.body;
  ctx.shared.securityTxtIncomplete = securityTxtResult.check.status === "error";

  const homepageCheck = (check: Check): Check => incompleteHomepage(ctx.shared)
    ? { id: check.id, label: check.label, status: "error",
      detail: ctx.shared.pageOverHtmlLimit ? "Homepage " + HTML_LIMIT_DETAIL : "Homepage could not be fully inspected" }
    : check;

  const checks: Check[] = [
    openApiResult.check, graphqlResult.check, sitemapResult.check,
    markdownResult.check, llmsTxtResult.check, llmsFullTxtCheck,
    mcpResult.check, homepageCheck(jsonLdCheck), homepageCheck(schemaOrgCheck), securityTxtResult.check,
    a2aAgentCardCheck,
  ];

  const { score, scoreLabel } = scoreChecks(checks, CHECK_WEIGHTS, 60, 30);

  return { id: 2, name: "Standards", status: "evaluated", score, scoreLabel, checks, durationMs: Math.round(performance.now() - start) };
}
