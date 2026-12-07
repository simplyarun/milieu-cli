import { parseReference } from "../../utils/url.js";
import type { HttpResponse, HttpSuccess } from "../../core/types.js";
import { inspectableHtml, looksLikeHtml } from "../../utils/html.js";
import { isHtmlMediaType, mediaType } from "../../utils/http-types.js";
import { httpGet } from "../../utils/http-client.js";
import { gradeLlmsIndex } from "../standards/llms-txt.js";
import { isMarkdownContentType } from "../standards/markdown-negotiation.js";
import { completeRepresentation, MAX_RECORDED_URL, safeUrl, type DocFetch } from "./published-routes.js";

export const DOCS_BODY_LIMIT = 1_048_576;

function docGet(url: URL, timeout?: number) {
  return httpGet(url.href, { timeout, retry: false, maxRedirects: 0, maxBodyBytes: DOCS_BODY_LIMIT });
}

/** A docs response is parsed only when it is served as HTML; Markdown and other bodies keep their content. */
export function inspectableDoc<T extends HttpResponse>(response: T): T {
  return isHtmlMediaType(mediaType(response.ok ? response.headers : undefined)) ? inspectableHtml(response) : response;
}

export async function boundedDocGet(url: URL, redirectOrigins: string[], timeout?: number) {
  return inspectableDoc(await httpGet(url.href, { timeout, retry: false, maxRedirects: 5, redirectOrigins, maxBodyBytes: DOCS_BODY_LIMIT }));
}

function stateOf(response: HttpResponse) {
  if (response.ok) return completeRepresentation(response) ? "complete" : "incomplete";
  const status = response.response?.status ?? response.error.statusCode;
  return response.error.kind === "http_error" && (status === 404 || status === 410) ? "absent" : "incomplete";
}

const MAX_INDEX_LINKS = 32;

/** The first distinct guide links of an index, and whether any link was left out of them. */
function markdownLinks(body: string, base: string) {
  const links = new Set<string>();
  let truncated = false;
  // llms.txt section entries are Markdown list items containing a link.
  for (const match of body.matchAll(/^[ \t]*[-*+][ \t]+\[[^\]\r\n]*\]\([ \t]*(?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t][^)\r\n]*)?\)/gm)) {
    const url = parseReference(match[1] ?? match[2], base);
    if (!url || !safeUrl(url)) continue;
    const link = url.origin + url.pathname;
    if (link.length > MAX_RECORDED_URL) { truncated = true; continue; }
    if (links.has(link)) continue;
    // A true total would hold every distinct link of a body of up to 5 MiB in memory.
    if (links.size === MAX_INDEX_LINKS) return { links: [...links], truncated: true };
    links.add(link);
  }
  return { links: [...links], truncated };
}

/**
 * Only the first eligible published docs page contributes supplementary reads. They stay on that page's origin;
 * `siteOrigins` are the origins a cached response may have crossed on its way there.
 */
export async function discoverDocsFormats(
  doc: DocFetch & { response: HttpSuccess }, siteOrigins: string[], cache: Map<string, HttpResponse>, timeout?: number,
) {
  const page = new URL(doc.response.url);
  const origin = page.origin;
  const pageMarkdown = isMarkdownContentType(doc.response.headers) && !looksLikeHtml(doc.response.body);
  const anchors = doc.document?.links ?? [];
  const explicit = anchors.find(url => safeUrl(url) && url.origin === origin && /\/llms\.txt$/i.test(url.pathname));
  const directory = page.pathname.endsWith("/") || /\.[^/]+$/.test(page.pathname) ? page.href : page.href + "/";
  const indexUrl = explicit ?? new URL("llms.txt", directory);
  async function read(url: URL) {
    let result = cache.get(url.href);
    if (!result) {
      // llms.txt and Markdown alternates are never parsed as HTML.
      result = await docGet(url, timeout);
      cache.set(url.href, result);
    }
    const state = result.ok && [...result.redirects, result.url].some(address => {
      const hop = new URL(address);
      return !siteOrigins.includes(hop.origin) || !safeUrl(hop);
    }) ? "incomplete" : stateOf(result);
    return { result, state };
  }
  const index = await read(indexUrl);
  const indexResult = index.result;
  const graded = indexResult.ok && index.state === "complete" && !looksLikeHtml(indexResult.body)
    ? gradeLlmsIndex(indexResult) : undefined;
  const { links, truncated } = graded?.body && indexResult.ok ? markdownLinks(graded.body, indexResult.url) : { links: [], truncated: false };
  const hasHeading = graded?.body && /^#\s+\S/.test(graded.body.trim());
  // A link left out of the stored list was still found.
  const indexVerified = Boolean(hasHeading && (graded?.check.status === "pass" || links.length || truncated));
  const indexState = index.state === "complete" ? (indexVerified ? "verified" : "unverified") : index.state;
  const alternate = doc.document?.markdownAlternates.find(url => url.origin === origin && safeUrl(url));
  let markdown: { url: string; source: string; state: string } | undefined;
  if (pageMarkdown) {
    markdown = { url: page.href, source: "docs-page", state: "verified" };
  } else if (alternate) {
    const { result, state } = await read(alternate);
    const verified = result.ok && isMarkdownContentType(result.headers) && !!result.body.trim() && !looksLikeHtml(result.body);
    markdown = { url: alternate.href, source: "published-alternate", state: state === "complete" ? (verified ? "verified" : "unverified") : state };
  }
  return { pageUrl: page.href, index: { url: indexUrl.href, source: explicit ? "published-link" : "docs-path",
    state: indexState, links, ...(truncated && { linksTruncated: true }), ...(!indexResult.ok && { errorKind: indexResult.error.kind }) }, ...(markdown && { markdown }) };
}
