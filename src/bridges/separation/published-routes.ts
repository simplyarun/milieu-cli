import { isHtmlMediaType, isMarkdownMediaType, mediaType } from "../../utils/http-types.js";
import type { DefaultTreeAdapterTypes } from "parse5";
import { looksLikeHtml, parseHtml } from "../../utils/html.js";
import { documentBase, parseReference } from "../../utils/url.js";
import type { Check, ContentSource, HttpResponse, HttpSuccess } from "../../core/types.js";

/** Well-known paths for developer documentation */
export const DOC_PATHS = [
  "/docs",
  "/developers",
  "/developer",
  "/api/docs",
  "/documentation",
] as const;

export function docPathMatches(url: URL, path: string): boolean {
  return (url.pathname.toLowerCase() + "/").includes(path + "/");
}

export function isDeveloperDocsLink(url: URL): boolean {
  return /^(?:docs|developers?)\.[^.]+\./i.test(url.hostname) || DOC_PATHS.some(path => docPathMatches(url, path));
}

export function relatedHost(url: URL, site: URL): boolean {
  const domain = site.hostname.replace(/^www\./i, "");
  return url.hostname === domain || url.hostname.endsWith("." + domain);
}

// A clipped URL names a different resource, so a longer one is counted but left out of a stored sample.
export const MAX_RECORDED_URL = 2048;
const MAX_RECORDED_URLS = 100;
// Keeps the sum of Bridge 3's samples well inside the worker's 2 MiB report limit.
const MAX_RECORDED_CHARS = 32_768;

/** Report fields for a deduplicated inventory: a bounded sample under `field`, its total, and a flag when cut. */
export function urlSample(field: string, urls: Iterable<string>): Record<string, unknown> {
  const sample: string[] = [];
  let total = 0;
  let chars = 0;
  for (const url of urls) {
    total++;
    if (sample.length < MAX_RECORDED_URLS && url.length <= MAX_RECORDED_URL && chars + url.length <= MAX_RECORDED_CHARS) {
      sample.push(url);
      chars += url.length;
    }
  }
  return { [field]: sample, [field + "Total"]: total, ...(sample.length < total && { [field + "Truncated"]: true }) };
}

export interface DiscoverySource extends ContentSource {
  url?: string;
  document?: ReturnType<typeof readDocument>;
  markdown?: boolean;
}

// Only body-only callers need a base for resolving relative links.
export function sourceDocument(source: DiscoverySource) {
  return source.document ?? readDocument(source.content, source.url ?? "https://source.invalid/");
}

export function isMarkdownSource(source: DiscoverySource): boolean {
  return source.markdown ?? !/<(?:!--|[a-z][\w:-]*(?:[\s/>]))/i.test(source.content);
}

export function markdownLinks(text: string) {
  return text.matchAll(/\[([^\[\]\r\n]{0,512})\]\([ \t]{0,32}<?([^()<>\s]{1,2048})>?[ \t]{0,32}\)/g);
}

export type DocState = "verified" | "homepage-fallback" | "login-interstitial" | "unverified" | "absent" | "incomplete";
export interface DocFetch {
  requestedUrl: string;
  response: HttpResponse;
  /** The request inspected an eligible documentation link published on the homepage. */
  linked?: boolean;
  state?: DocState;
  document?: ReturnType<typeof readDocument>;
}
export interface PublishedSources {
  homeLinks: URL[];
  siteOrigins?: readonly string[];
  homeDocument?: ReturnType<typeof readDocument>;
  docs: DocFetch[];
}

export function safeUrl(url: URL): boolean {
  return (url.protocol === "https:" || url.protocol === "http:") && !url.search && !url.username && !url.password;
}

/**
 * What the resolved links of one document may hold, each counted as its length plus the 300 bytes a URL takes. A
 * relative link under a base or page URL near the length limit resolves to that length: 15,000 of them, 300 KB of
 * markup, once held 120 MB.
 */
const DOC_LINKS_SIZE = 2 * 1024 * 1024;
/** The homepage's links are the ones the report counts, and its body may be five times a docs page's. */
export const HOME_LINKS_SIZE = 8 * DOC_LINKS_SIZE;

export function readDocument(body: string, documentUrl?: string, linksSize = DOC_LINKS_SIZE) {
  const document = parseHtml(body);
  type Node = DefaultTreeAdapterTypes.ChildNode;
  const nodes: { node: Node; heading: boolean; form: boolean; anchor: boolean }[] =
    [...document.childNodes].reverse().map(node => ({node, heading: false, form: false, anchor: false}));
  const hrefs = new Set<string>();
  const alternates = new Set<string>();
  const headings: string[] = [];
  const visible: string[] = [];
  let passwordForm = false;
  let hasForm = false;
  const webhookSignals = new Set<string>();
  let base: string | null | undefined;
  while (nodes.length) {
    const { node, heading, form, anchor } = nodes.pop()!;
    if (node.nodeName === "#text" && "value" in node) {
      if (/webhook/i.test(node.value)) {
        if (anchor) webhookSignals.add("webhook link text");
        if (heading) webhookSignals.add("webhook heading");
      }
      if (heading) headings.push(node.value);
      else visible.push(node.value);
    }
    if (!("tagName" in node)) continue;
    const tag = node.tagName;
    if (node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
      ["template", "script", "style", "noscript"].includes(tag) || node.attrs.some(a => a.name === "hidden")) continue;
    const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
    const href = attr("href");
    if (tag === "base" && href !== undefined && base === undefined) base = documentBase(href, documentUrl);
    if (tag === "a" && href) {
      hrefs.add(href);
      if (/webhook/i.test(href)) webhookSignals.add("webhook link");
    }
    if (tag === "link" && href && attr("rel")?.toLowerCase().split(/\s+/).includes("hub")) {
      webhookSignals.add("websub hub");
    }
    if (tag === "link" && href !== undefined && attr("rel")?.toLowerCase().split(/\s+/).includes("alternate") &&
      isMarkdownMediaType(attr("type")?.split(";")[0].trim().toLowerCase() ?? "")) alternates.add(href);
    if (tag === "form") hasForm = true;
    if (form && tag === "input" && attr("type")?.toLowerCase() === "password") passwordForm = true;
    for (let i = node.childNodes.length - 1; i >= 0; --i) {
      nodes.push({ node: node.childNodes[i], heading: heading || /^(title|h[1-6])$/.test(tag), form: form || tag === "form", anchor: anchor || tag === "a" });
    }
  }
  let room = linksSize;
  function resolve(raw: Set<string>) {
    const urls = new Map<string, URL>();
    for (const href of raw) {
      // Under a base the scan cannot use (null), only an absolute link resolves.
      const url = parseReference(href, base === null ? undefined : base ?? documentUrl);
      if (!url || !["http:", "https:"].includes(url.protocol)) continue;
      url.hash = "";
      if (urls.has(url.href)) continue;
      if ((room -= url.href.length + 300) < 0) break;
      urls.set(url.href, url);
    }
    return [...urls.values()];
  }
  const markdownAlternates = resolve(alternates);
  const links = resolve(hrefs);
  // linksCut: a link was left out, so a check that finds nothing among those kept has not measured a miss.
  return { links, markdownAlternates, linksCut: room < 0, headings: headings.join(" "), text: visible.join(" "), webhookSignals, passwordForm, hasForm };
}

export function htmlLinks(body: string, documentUrl?: string): URL[] {
  return readDocument(body, documentUrl).links;
}

function cleanFetch(response: HttpSuccess): boolean {
  return [...response.redirects, response.url].every(raw => safeUrl(new URL(raw)));
}

export function completeRepresentation(response: HttpSuccess): boolean {
  return response.status >= 200 && response.status < 300 && response.status !== 206 &&
    !response.bodyIncomplete && response.headers["content-range"] === undefined;
}

function isCompleteHtml(response: HttpSuccess): boolean {
  return completeRepresentation(response) && isHtmlMediaType(mediaType(response.headers));
}

const DOC_HEADING = /\b(?:documentation|docs|api reference|developer (?:guide|portal)|quick[ -]?start|getting started|integration guide)\b/i;
function hasDocContent(text: string): boolean {
  return /\b(?:API|endpoints?|SDK|install|curl|integration|authentication|OpenAPI)\b/i.test(text) ||
    /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD)\s+\//.test(text);
}

export function classifyDoc(doc: DocFetch, homeUrl?: string, homeBody?: string, ownHomepage = false): DocState {
  const response = doc.response;
  if (!response.ok) {
    const code = response.response?.status ?? response.error.statusCode;
    return response.error.kind === "http_error" && (code === 404 || code === 410) ? "absent" : "incomplete";
  }
  if (!completeRepresentation(response) || !cleanFetch(response)) return "incomplete";
  const url = new URL(response.url);
  const home = homeUrl && URL.parse(homeUrl);
  if (!ownHomepage && ((home && url.origin === home.origin && url.pathname === home.pathname) ||
    (homeBody?.trim() && homeBody.trim() === response.body.trim()))) return "homepage-fallback";
  const type = mediaType(response.headers);
  if (isMarkdownMediaType(type) && !looksLikeHtml(response.body)) {
    const lines = response.body.split(/\r?\n/);
    const heading = lines.some(line => /^#{1,3}\s/.test(line) && DOC_HEADING.test(line));
    const content = lines.filter(line => !/^\s*#/.test(line)).join(" ");
    return heading && hasDocContent(content) ? "verified" : "unverified";
  }
  if (!isHtmlMediaType(type)) return "unverified";
  const parsed = doc.document ??= readDocument(response.body, response.url);
  if (parsed.passwordForm || (parsed.hasForm && /\/(?:sign[-_]?in|log[-_]?in)(?:\/|$)/i.test(url.pathname) &&
      /\b(?:sign in|log in|login)\b/i.test(parsed.text))) return "login-interstitial";
  return DOC_HEADING.test(parsed.headings) && hasDocContent(parsed.text) ? "verified" : "unverified";
}

export function docFetchFor(link: URL, docs: PublishedSources["docs"], siteOrigins: readonly string[]) {
  if (!siteOrigins.includes(link.origin)) return;
  return docs.find(({ requestedUrl, response }) => {
    if (!response.ok) return requestedUrl === link.href;
    if (requestedUrl !== link.href && response.url !== link.href && !response.redirects.includes(link.href)) return false;
    return [requestedUrl, ...response.redirects, response.url].every(raw => siteOrigins.includes(new URL(raw).origin));
  });
}

export function linkedDocWasFetched(sources: PublishedSources, homepage: HttpSuccess): boolean {
  const origins = sources.siteOrigins ?? [new URL(homepage.url).origin];
  return isCompleteHtml(homepage) && cleanFetch(homepage) && sources.homeLinks.some(link => {
    if (!isDeveloperDocsLink(link) || !safeUrl(link)) return false;
    const doc = docFetchFor(link, sources.docs, origins);
    return !!doc && (doc.state ?? classifyDoc(doc, homepage.url, homepage.body)) === "verified";
  });
}

/** Entry paths from the homepage, homepage-linked docs, and a catalog used to verify this contract. */
export function contractRoutes(
  spec: Check | undefined, verifiedUrls: string[], homepage: HttpSuccess | undefined,
  sources: PublishedSources | undefined,
) {
  const documentUrl = spec?.data?.documentUrl;
  if (spec?.status !== "pass" || typeof documentUrl !== "string" || spec.data?.documentHasQuery ||
      !verifiedUrls.includes(documentUrl)) return { capabilities: [], complete: false, catalogVerified: false };

  const routes = new Map<string, { source: string; target: string }>();
  const published = spec.data?.catalogRoute as { source?: string; target?: string } | undefined;
  if (spec.data?.source === "api-catalog" && typeof published?.source === "string" &&
      typeof published.target === "string" && verifiedUrls.includes(published.target)) {
    routes.set(published.source + "\n" + published.target, { source: published.source, target: published.target });
  }
  const catalogVerified = routes.size > 0;
  // A route left out of the stored inventory makes it incomplete, so milieu diff cannot read it as removed.
  const stored = () => [...routes.values()].filter(route => route.source.length <= MAX_RECORDED_URL && route.target.length <= MAX_RECORDED_URL);
  // A hit at a guessed path proves the contract exists, but supplies no published route.
  const capability = { id: "openapi-description", label: "Discover the OpenAPI contract", routes: stored() };
  if (!homepage || !sources || !cleanFetch(homepage) || !isCompleteHtml(homepage)) {
    return { capabilities: [capability], complete: false, catalogVerified };
  }

  // A route could be among the links an inventory left out.
  let complete = !sources.homeDocument?.linksCut;
  const targets = new Set(verifiedUrls);
  function inspectLinks(source: string, links: URL[]) {
    for (const link of links) {
      const target = link.origin + link.pathname;
      if (!targets.has(target)) continue;
      if (!safeUrl(link)) { complete = false; continue; }
      routes.set(source + "\n" + target, { source, target });
    }
  }
  const homeSource = new URL(homepage.url);
  const origins = sources.siteOrigins ?? [homeSource.origin];
  inspectLinks(homeSource.origin + homeSource.pathname, sources.homeLinks);

  const readDocs = new Set<string>();
  for (const link of sources.homeLinks) {
    if (!isDeveloperDocsLink(link) || targets.has(link.origin + link.pathname)) continue;
    const doc = docFetchFor(link, sources.docs, origins);
    if (!doc || !safeUrl(link)) { complete = false; continue; }
    if (!doc.response.ok) {
      const status = doc.response.response?.status ?? doc.response.error.statusCode;
      const final = URL.parse(doc.response.error.url);
      if (doc.response.error.kind !== "http_error" || !final || !safeUrl(final) ||
          (status !== 404 && status !== 410)) complete = false;
      continue;
    }
    if (!cleanFetch(doc.response) || !isCompleteHtml(doc.response)) { complete = false; continue; }
    const state = doc.state ?? classifyDoc(doc, homepage.url, homepage.body);
    if (state !== "verified") {
      if (state === "incomplete" || state === "unverified") complete = false;
      continue;
    }
    if (readDocs.has(doc.response.url)) continue;
    readDocs.add(doc.response.url);
    const source = new URL(doc.response.url);
    const document = doc.document ?? readDocument(doc.response.body, source.href);
    if (document.linksCut) complete = false;
    inspectLinks(source.origin + source.pathname, document.links);
  }
  capability.routes = stored();
  return { capabilities: [capability], complete: complete && capability.routes.length === routes.size, catalogVerified };
}
