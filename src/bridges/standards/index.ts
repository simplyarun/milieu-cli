import { scoreChecks } from "../../core/scoring.js";
import { BRIDGES, type BridgeResult, type Check, type ScanContext } from "../../core/types.js";
import { incompleteHomepage } from "../evidence.js";
import { checkOpenApi, withRegistry } from "./openapi.js";
import { checkLlmsTxt, checkLlmsFullTxt } from "./llms-txt.js";
import { checkMcpEndpoint, MCP_PATH } from "./mcp.js";
import { HTML_LIMIT_DETAIL, htmlElements } from "../../utils/html.js";
import { checkJsonLd, extractJsonLdBlocks, jsonLdScripts } from "./json-ld.js";
import { checkSchemaOrg, itemtypes } from "./schema-org.js";
import { checkSecurityTxt } from "./well-known.js";
import { checkGraphql } from "./graphql.js";
import { checkSitemap } from "./sitemap.js";
import { checkMarkdownNegotiation } from "./markdown-negotiation.js";
import { checkA2aAgentCard } from "./a2a-agent-card.js";
import { extractTosUrlFromHtml, securityTxtContact } from "../context/tos-contact.js";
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

/** What the homepage checks read from the page's tree. An element keeps the whole tree in memory, so none leaves here. */
function readHomepage(pageBody: string, pageUrl: string, siteUrl: string) {
  const elements = [...htmlElements(pageBody)];
  return { scripts: jsonLdScripts(elements), itemtypes: itemtypes(elements), termsUrl: extractTosUrlFromHtml(elements, pageUrl, siteUrl) };
}

/**
 * The checks on the homepage's markup, and its Terms link. The page's tree can take half the bridge's heap and so
 * can one JSON-LD block once it is parsed: the tree is let go before a block is parsed, and the blocks' text here.
 */
function checkHomepage(pageBody: string, pageUrl: string, siteUrl: string) {
  const { scripts, itemtypes, termsUrl } = readHomepage(pageBody, pageUrl, siteUrl);
  const jsonLdCheck = checkJsonLd(extractJsonLdBlocks(scripts));
  return { jsonLdCheck, schemaOrgCheck: checkSchemaOrg(itemtypes, jsonLdCheck), termsUrl };
}

export async function runStandardsBridge(ctx: ScanContext): Promise<BridgeResult<2>> {
  const start = performance.now();
  const pageBody = ctx.shared.pageBody ?? "";
  const robotsSitemaps = ctx.shared.robotsSitemaps ?? [];

  const { baseUrl, options: { timeout, registryLookup } } = ctx;
  const sitemap = checkSitemap(baseUrl, robotsSitemaps, timeout, ctx.shared.robotsSitemapsCut);
  const llms = checkLlmsTxt(baseUrl, timeout);
  // The declaration is requested here, among the first probes, and named only as the check that reads it: a
  // response this function names is held, body and all, for as long as the bridge runs.
  const mcp = Promise.all([llms, httpGet(new URL(MCP_PATH, baseUrl).href, { timeout, headers: { Accept: "application/json" } })])
    .then(([index, response]) => checkMcpEndpoint(baseUrl, timeout, pageBody, index.body ?? undefined, response));
  const probes = Promise.all([
    sitemap, checkMarkdownNegotiation(baseUrl, timeout), llms, checkLlmsFullTxt(baseUrl, timeout),
    // Context reports one Contact line of security.txt. It is read as the file arrives, and the file let go.
    checkSecurityTxt(baseUrl, timeout).then(({ check, body }) => ({ check, contact: body ? securityTxtContact(body) : null })),
    checkA2aAgentCard(baseUrl, timeout),
    sitemap.then(result => checkOpenApi(baseUrl, timeout, result.apiRelevantUrls, false, ctx.shared.pageResponse)),
    checkGraphql(baseUrl, timeout, ctx.shared.pageUrl), mcp,
  ]);

  // The homepage is read while the answers are on their way, when the bridge holds the least.
  const { jsonLdCheck, schemaOrgCheck, termsUrl } = checkHomepage(pageBody, ctx.shared.pageUrl ?? baseUrl, baseUrl);

  const [sitemapResult, markdownResult, llmsTxtResult, llmsFullTxtCheck, securityTxtResult, a2aAgentCardCheck,
    localOpenApi, graphqlResult, mcpResult] = await probes;

  const openApiResult = !localOpenApi.detected && registryLookup !== false
    ? await withRegistry(localOpenApi, baseUrl, timeout) : localOpenApi;

  // Store results for downstream bridges
  ctx.shared.openApiCheck = openApiResult.check;
  ctx.shared.graphqlCheck = graphqlResult.check;
  ctx.shared.openApiDocumentUrls = openApiResult.verifiedDocumentUrls ?? [];
  ctx.shared.openApiDetected = openApiResult.detected;
  ctx.shared.openApiSpecText = openApiResult.specText;
  ctx.shared.openApiDiscoveryIncomplete = openApiResult.check.status === "error";
  ctx.shared.openApiHasWebhooks = openApiResult.hasWebhooks;
  ctx.shared.openApiHasCallbacks = openApiResult.hasCallbacks;
  ctx.shared.graphqlDetected = graphqlResult.detected;
  ctx.shared.llmsTxtBody = llmsTxtResult.body;
  ctx.shared.rootLlmsResponse = llmsTxtResult.response;
  ctx.shared.securityTxtContact = securityTxtResult.contact;
  ctx.shared.securityTxtIncomplete = securityTxtResult.check.status === "error";
  // Read here, where the page is parsed already. Context holds the parsed spec, and with a parsed page beside it
  // the two could take more than its heap.
  ctx.shared.pageTermsUrl = termsUrl;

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

  return { ...BRIDGES[2], status: "evaluated", score, scoreLabel, checks, durationMs: Math.round(performance.now() - start) };
}
