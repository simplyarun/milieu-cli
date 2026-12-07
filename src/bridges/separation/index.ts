import type { BridgeResult, Check, ScanContext } from "../../core/types.js";
import { HTML_LIMIT_DETAIL } from "../../utils/html.js";
import { isHtmlMediaType, isMarkdownMediaType, mediaType } from "../../utils/http-types.js";
import { incompleteHomepage, unmeasured } from "../standards/probe-evidence.js";
import { checkApiPresence } from "./api-presence.js";
import { contractRoutes, linkedDocWasFetched, type DiscoverySource, type DocFetch } from "./published-routes.js";
import { summarizeSeparation } from "./evidence-summary.js";
import { checkDeveloperDocs } from "./developer-docs.js";
import { checkSdkReferences } from "./sdk-references.js";
import { checkWebhookSupport } from "./webhook-support.js";

function unreadDoc({ response, linked }: DocFetch): boolean {
  if (!response.ok && response.error.kind !== "body_too_large") {
    // A chain stopped by the origin or hop limit never delivered its destination.
    return linked === true && response.error.kind === "http_error" &&
      (response.error.statusCode === undefined || [301, 302, 303, 307, 308].includes(response.error.statusCode));
  }
  const type = response.ok ? mediaType(response.headers) : response.error.contentType;
  return (!type || isHtmlMediaType(type) || isMarkdownMediaType(type)) && (!response.ok || unmeasured(response));
}

/** Gather integration evidence from the homepage, llms.txt, and verified documentation. */
export async function runSeparationBridge(
  ctx: ScanContext,
): Promise<BridgeResult<3>> {
  const start = performance.now();

  const {
    pageBody = "", pageHeaders = {}, openApiDetected = false, openApiHasWebhooks = false,
    openApiHasCallbacks = false, graphqlDetected = false, llmsTxtBody, pageResponse: homepage,
    openApiCheck, graphqlCheck, rootLlmsResponse,
  } = ctx.shared;
  const pageUrl = homepage?.url ?? ctx.shared.pageUrl ?? (ctx.shared.pageBody !== undefined ? ctx.baseUrl : null);
  const devDocsResult = await checkDeveloperDocs(ctx.baseUrl, pageBody, ctx.options.timeout, homepage ?? pageUrl, rootLlmsResponse);

  // Assemble content sources from all available bodies
  const contentSources: DiscoverySource[] = [];
  if (pageBody) contentSources.push({ content: pageBody, source: "homepage",
    url: pageUrl ?? ctx.baseUrl, document: devDocsResult.routeSources?.homeDocument });
  if (llmsTxtBody) contentSources.push({ content: llmsTxtBody, source: "llms.txt", markdown: true,
    url: rootLlmsResponse?.ok ? rootLlmsResponse.url : new URL("/llms.txt", ctx.baseUrl).href });
  contentSources.push(...devDocsResult.pages);

  // Run 3 synchronous pure-function checks with assembled content sources
  const apiPresenceCheck = checkApiPresence(openApiDetected, contentSources, pageHeaders, graphqlDetected, pageUrl ?? ctx.baseUrl, ctx.baseUrl);
  const routeEvidence = contractRoutes(openApiCheck, ctx.shared.openApiDocumentUrls ?? [],
    homepage, devDocsResult.routeSources);
  apiPresenceCheck.data = {
    ...apiPresenceCheck.data, routeEvidence,
    ...(routeEvidence.capabilities.length ? { descriptionSource: openApiCheck?.data?.documentUrl } : {}),
  };
  if (homepage && devDocsResult.routeSources) {
    devDocsResult.check.data = { ...devDocsResult.check.data,
      linkedAndFetched: linkedDocWasFetched(devDocsResult.routeSources, homepage) };
  }
  const sdkRefsCheck = checkSdkReferences(contentSources, { homepage, docs: devDocsResult.routeSources });
  const webhookCheck = checkWebhookSupport(contentSources, {
    pageHeaders,
    openApiHasWebhooks,
    openApiHasCallbacks,
  });

  const unread = incompleteHomepage(ctx.shared) || !!devDocsResult.routeSources?.docs.some(unreadDoc);
  // So does a link inventory that left links out, for the checks that read links.
  const linksCut = contentSources.some(source => source.document?.linksCut);
  const evidence = (check: Check, incomplete = unread): Check => incomplete && check.status === "fail"
    ? { ...check, status: "error", detail: ctx.shared.pageOverHtmlLimit
      ? "Homepage " + HTML_LIMIT_DETAIL : "One or more sources for this check could not be fully inspected." }
    : check;

  // Assemble checks array in order
  const checks: Check[] = [
    evidence(apiPresenceCheck, unread || linksCut),
    devDocsResult.check,
    evidence(sdkRefsCheck, unread || linksCut),
    evidence(webhookCheck),
  ];

  return {
    id: 3,
    name: "Separation",
    status: "evaluated",
    score: null,
    scoreLabel: null,
    checks,
    message: summarizeSeparation(checks, openApiCheck, graphqlCheck),
    durationMs: Math.round(performance.now() - start),
  };
}
