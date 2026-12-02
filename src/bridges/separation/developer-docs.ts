import { isMarkdownMediaType, mediaType } from "../../utils/http-types.js";
import type { Check, HttpResponse, HttpSuccess } from "../../core/types.js";
import { classifyDoc, completeRepresentation, DOC_PATHS, docFetchFor, docPathMatches, isDeveloperDocsLink,
  readDocument, relatedHost, safeUrl, type DiscoverySource, type DocFetch, type PublishedSources } from "./published-routes.js";
import { boundedDocGet, DOCS_BODY_LIMIT, discoverDocsFormats, inspectableDoc } from "./docs-discovery.js";
import { httpGet } from "../../utils/http-client.js";

export interface DeveloperDocsResult {
  check: Check;
  pages: DiscoverySource[];
  routeSources?: PublishedSources;
}

function displayUrl(raw: string) {
  const url = new URL(raw);
  return url.origin + url.pathname;
}

/** Keep the published inventory, observed fetches, and verified documentation independently attributable. */
export async function checkDeveloperDocs(
  baseUrl: string, html: string, timeout?: number, homepage: string | HttpSuccess | null = baseUrl,
  rootIndex?: HttpResponse,
): Promise<DeveloperDocsResult> {
  const origin = new URL(baseUrl).origin;
  const pageUrl = typeof homepage === "string" ? homepage : homepage?.url;
  const linksMeasured = typeof homepage === "string" || (homepage !== null && completeRepresentation(homepage));
  const homeDocument = readDocument(html, pageUrl ?? baseUrl);
  const homeLinks = homeDocument.links;
  const site = new URL(pageUrl ?? baseUrl);
  const candidates = homeLinks.filter(isDeveloperDocsLink);
  const linkedDocs = candidates.filter(url => relatedHost(url, site) && !url.username && !url.password);
  const linkedUrls = [...new Set(linkedDocs.map(url => displayUrl(url.href)))];
  const externalOrigins = [...new Set(candidates.filter(url => safeUrl(url) && url.origin !== origin).map(url => url.origin))];
  const first = linkedDocs.find(url => safeUrl(url) && url.origin === origin);
  const docs: DocFetch[] = await Promise.all(DOC_PATHS.map(async path => {
    const requestedUrl = new URL(path, baseUrl).href;
    return { requestedUrl, response: inspectableDoc(await httpGet(requestedUrl, { timeout, maxBodyBytes: DOCS_BODY_LIMIT })) };
  }));
  // A docs origin can present its genuine documentation at its own observed homepage.
  let ownHome: DocFetch | undefined;
  if (homepage && typeof homepage !== "string" && safeUrl(new URL(homepage.url)) &&
      new URL(homepage.url).origin === origin && isDeveloperDocsLink(new URL(homepage.url))) {
    ownHome = { requestedUrl: homepage.url, response: homepage, document: homeDocument };
    ownHome.state = classifyDoc(ownHome, undefined, undefined, true);
    if (ownHome.state === "verified") docs.unshift(ownHome);
  }
  let selected = first ? docFetchFor(first, docs) : undefined;
  if (first && !selected && linksMeasured) {
    selected = { requestedUrl: first.href, response: await boundedDocGet(first, timeout) };
    docs.push(selected);
  }
  const cache = new Map<string, HttpResponse>();
  if (rootIndex) cache.set(new URL("/llms.txt", origin).href, rootIndex);
  const pages: DiscoverySource[] = [];
  const fetchedUrls = new Set<string>();
  const verifiedUrls = new Set<string>();
  const verifiedPaths = new Set<string>();
  const observations = docs.map(doc => {
    const response = doc.response;
    const state = doc.state ??= classifyDoc(doc, pageUrl, html);
    const requestedUrl = displayUrl(doc.requestedUrl);
    cache.set(doc.requestedUrl, response);
    const finalUrl = displayUrl(response.ok ? response.url : response.error.url);
    const status = response.ok ? response.status : response.response?.status ?? response.error.statusCode;
    if (response.ok) {
      fetchedUrls.add(finalUrl);
      if (safeUrl(new URL(response.url))) cache.set(response.url, response);
      if (state === "verified") {
        verifiedPaths.add(new URL(doc.requestedUrl).pathname);
        if (!verifiedUrls.has(finalUrl)) pages.push({ content: response.body, url: response.url, document: doc.document,
          markdown: isMarkdownMediaType(mediaType(response.headers)),
          source: new URL(finalUrl).origin === origin ? new URL(finalUrl).pathname : finalUrl });
        verifiedUrls.add(finalUrl);
      }
    }
    return { requestedUrl, finalUrl, status, state, ...(!response.ok && { errorKind: response.error.kind }) };
  });
  const fetchesComplete = !observations.some(item => item.state === "incomplete");
  const paths = [...new Set([...verifiedPaths, ...DOC_PATHS.filter(path => linkedDocs.some(url => docPathMatches(url, path)))])];
  const supplementary = linksMeasured && selected?.state === "verified" && selected.response.ok &&
    new URL(selected.response.url).origin === origin && selected.response.redirects.every(raw => new URL(raw).origin === origin)
    ? await discoverDocsFormats({ ...selected, response: selected.response }, origin, cache, timeout) : undefined;
  const data = { paths, linkedUrls, fetchedUrls: [...fetchedUrls], verifiedUrls: [...verifiedUrls], linksMeasured,
    fetchesComplete, observations, externalOrigins, ...(supplementary && { supplementary }) };
  const status = verifiedUrls.size || linkedUrls.length ? "pass" : !fetchesComplete || !linksMeasured ? "error" : "fail";
  const destination = selected ?? docs.find(doc => doc.state && doc.state !== "absent");
  const destinationDetail: Record<string, string> = {
    "homepage-fallback": "returned the homepage", "login-interstitial": "returned a sign-in page",
    unverified: "returned a page with unverified documentation", absent: "returned a missing document",
    incomplete: "could not be fully measured",
  };
  const destinationNote = destination?.state && destinationDetail[destination.state];
  const detail = verifiedUrls.size ? "Verified developer documentation at " + [...verifiedUrls][0] :
    linkedUrls.length ? "Published documentation link: " + (first ? displayUrl(first.href) : linkedUrls[0]) +
      (selected && destinationNote ? " (" + destinationNote + ")" : "") :
    destinationNote && destination ? displayUrl(destination.requestedUrl) + " " + destinationNote :
    status === "error" ? "Developer documentation could not be fully measured" : "No document at the checked documentation paths";
  return { check: { id: "developer_docs", label: "Developer Documentation", status, detail, data }, pages, routeSources: { homeDocument, homeLinks, docs } };
}
