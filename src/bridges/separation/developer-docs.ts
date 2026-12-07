import { isMarkdownMediaType, mediaType } from "../../utils/http-types.js";
import type { Check, HttpResponse, HttpSuccess } from "../../core/types.js";
import { classifyDoc, completeRepresentation, DOC_PATHS, docFetchFor, docPathMatches, isDeveloperDocsLink,
  HOME_LINKS_SIZE, MAX_RECORDED_URL, readDocument, relatedHost, safeUrl, urlSample, type DiscoverySource, type DocFetch, type PublishedSources } from "./published-routes.js";
import { boundedDocGet, DOCS_BODY_LIMIT, discoverDocsFormats, inspectableDoc } from "./docs-discovery.js";
import { httpGet } from "../../utils/http-client.js";
import { effectiveOrigin } from "../../utils/url.js";

export interface DeveloperDocsResult {
  check: Check;
  pages: DiscoverySource[];
  routeSources?: PublishedSources;
}

function displayUrl(raw: string) {
  const url = new URL(raw);
  return url.origin + url.pathname;
}

function displayed(url: string) {
  return url.length > MAX_RECORDED_URL ? " (URL exceeds display limit)" : ": " + url;
}

/** Keep the published inventory, observed fetches, and verified documentation independently attributable. */
export async function checkDeveloperDocs(
  baseUrl: string, html: string, timeout?: number, homepage: string | HttpSuccess | null = baseUrl,
  rootIndex?: HttpResponse,
): Promise<DeveloperDocsResult> {
  const baseOrigin = new URL(baseUrl).origin;
  const pageUrl = typeof homepage === "string" ? homepage : homepage?.url;
  // Only an observed same-site redirect moves the docs origin; a supplied page URL is just a link base.
  const origin = homepage && typeof homepage !== "string" ? effectiveOrigin(baseUrl, homepage.url) : baseOrigin;
  // After such a redirect the site answers on both origins.
  const own = origin === baseOrigin ? [origin] : [origin, baseOrigin];
  const linksMeasured = typeof homepage === "string" || (homepage !== null && completeRepresentation(homepage));
  const homeDocument = readDocument(html, pageUrl ?? baseUrl, HOME_LINKS_SIZE);
  const homeLinks = homeDocument.links;
  const site = new URL(pageUrl ?? baseUrl);
  const candidates = homeLinks.filter(isDeveloperDocsLink);
  const linkedDocs = candidates.filter(url => relatedHost(url, site) && !url.username && !url.password);
  const linkedUrls = [...new Set(linkedDocs.map(url => displayUrl(url.href)))];
  const externalOrigins = [...new Set(candidates.filter(url => safeUrl(url) && !own.includes(url.origin)).map(url => url.origin))];
  const linked = (target: string) => linkedDocs.find(url => safeUrl(url) && url.origin === target);
  const first = linked(origin) ?? linked(baseOrigin);
  const docs: DocFetch[] = await Promise.all(DOC_PATHS.map(async path => {
    const url = new URL(path, baseUrl);
    const requestedUrl = url.href;
    if (linkedDocs.some(link => link.href === requestedUrl)) {
      return { requestedUrl, response: await boundedDocGet(url, own, timeout), linked: true };
    }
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
  let selected = first ? docFetchFor(first, docs, own) : undefined;
  if (first && !selected && linksMeasured) {
    selected = { requestedUrl: first.href, response: await boundedDocGet(first, own, timeout), linked: true };
    docs.push(selected);
  }
  const cache = new Map<string, HttpResponse>();
  if (rootIndex) cache.set(new URL("/llms.txt", baseOrigin).href, rootIndex);
  // Bridge 2 followed the same-site redirect, so the landed index is already read.
  if (rootIndex?.ok && safeUrl(new URL(rootIndex.url))) cache.set(rootIndex.url, rootIndex);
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
        if (!verifiedUrls.has(finalUrl)) {
          const final = new URL(finalUrl);
          // Both of the site's origins can serve one path: the first copy takes the path label, the other its full URL.
          const byPath = own.includes(final.origin) && !pages.some(page => page.source === final.pathname);
          pages.push({ content: response.body, url: response.url, document: doc.document,
            markdown: isMarkdownMediaType(mediaType(response.headers)), source: byPath ? final.pathname : finalUrl });
        }
        verifiedUrls.add(finalUrl);
      }
    }
    return { requestedUrl, finalUrl, status, state, ...(!response.ok && { errorKind: response.error.kind }) };
  });
  const fetchesComplete = !observations.some(item => item.state === "incomplete");
  const paths = [...new Set([...verifiedPaths, ...DOC_PATHS.filter(path => linkedDocs.some(url => docPathMatches(url, path)))])];
  const supplementary = linksMeasured && selected?.state === "verified" && selected.response.ok &&
    [...selected.response.redirects, selected.response.url].every(raw => own.includes(new URL(raw).origin))
    ? await discoverDocsFormats({ ...selected, response: selected.response }, own, cache, timeout) : undefined;
  // Each link kept from a cut inventory is one the page has and is followed as such; the inventory is not every link.
  const data = { paths, ...urlSample("linkedUrls", linkedUrls), fetchedUrls: [...fetchedUrls], verifiedUrls: [...verifiedUrls],
    linksMeasured: linksMeasured && !homeDocument.linksCut,
    fetchesComplete, observations, ...urlSample("externalOrigins", externalOrigins), ...(supplementary && { supplementary }) };
  const status = verifiedUrls.size || linkedUrls.length ? "pass" : !fetchesComplete || !data.linksMeasured ? "error" : "fail";
  const destination = selected ?? docs.find(doc => doc.state && doc.state !== "absent");
  const destinationDetail: Record<string, string> = {
    "homepage-fallback": "returned the homepage", "login-interstitial": "returned a sign-in page",
    unverified: "returned a page with unverified documentation", absent: "returned a missing document",
    incomplete: "could not be fully measured",
  };
  const destinationNote = destination?.state && destinationDetail[destination.state];
  const detail = verifiedUrls.size ? "Verified developer documentation at " + [...verifiedUrls][0] :
    linkedUrls.length ? "Published documentation link" + displayed(first ? displayUrl(first.href) : linkedUrls[0]) +
      (selected && destinationNote ? " (" + destinationNote + ")" : "") :
    destinationNote && destination ? displayUrl(destination.requestedUrl) + " " + destinationNote :
    status === "error" ? "Developer documentation could not be fully measured" : "No document at the checked documentation paths";
  return { check: { id: "developer_docs", label: "Developer Documentation", status, detail, data }, pages, routeSources: { homeDocument, homeLinks, siteOrigins: own, docs } };
}
