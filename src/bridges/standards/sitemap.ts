import { parseReference, sameSiteOrigin } from "../../utils/url.js";
import { gunzipSync } from "node:zlib";
import { unmeasured } from "./probe-evidence.js";
import type { Check, HttpErrorKind } from "../../core/types.js";
import { httpGetBytes } from "../../utils/http-client.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SitemapResult {
  check: Check;
  /** All discovered <loc> URLs from the sitemap */
  urls: string[];
  /** URLs matching API-relevant patterns (for OpenAPI candidate feeding) */
  apiRelevantUrls: string[];
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Standard sitemap paths to probe (includes .gz variants) */
const SITEMAP_PATHS = [
  "/sitemap.xml",
  "/sitemap_index.xml",
  "/sitemap.xml.gz",
] as const;

/** Max body size for sitemap responses (1MB) */
const MAX_BODY_BYTES = 1_048_576;

/** Max decompressed size for .gz sitemaps (10MB) — bounds gzip-bomb expansion */
const MAX_DECOMPRESSED_BYTES = 10 * 1_048_576;

/** Max URLs to extract from a single sitemap */
const MAX_URLS_PER_SITEMAP = 1000;

/** Max child sitemaps to follow from a sitemap index */
const MAX_CHILD_SITEMAPS = 3;
const MAX_ROBOTS_SITEMAPS = 3;

/** API-relevant URLs stored in check.data; discovery still receives every one. */
const MAX_REPORTED_API_URLS = 20;
const MAX_REPORTED_URL_LENGTH = 2048;

/** Patterns that identify API-relevant URLs in sitemaps */
const API_URL_PATTERNS = [
  /\/openapi\.(?:json|ya?ml)$/i,
  /\/swagger\.(?:json|ya?ml)$/i,
  /\/api-docs(?:\/|$)/i,
  /\/graphql(?:\/|$)/i,
  /\/api\/v\d/i,
  /\/asyncapi\.(?:json|ya?ml)$/i,
];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-f]{1,6});/gi, (original, entity: string) => {
    if (!entity.startsWith("#")) return XML_ENTITIES[entity] ?? original;
    const hex = entity[1].toLowerCase() === "x";
    const n = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : original;
  });
}

function* locations(xml: string, prefix?: string): Generator<string> {
  // Tokenize bounded XML without resolving external entities or declarations.
  // Only <loc> and the root element's own prefix count: extension locs (image:loc, video:player_loc) are not pages.
  const names = new Set(prefix ? ["loc", `${prefix}:loc`] : ["loc"]);
  let offset = 0;
  let parts: string[] | undefined;
  while (offset < xml.length) {
    const start = xml.indexOf("<", offset);
    if (start === -1) break;
    if (parts) parts.push(decodeXml(xml.slice(offset, start)));
    if (xml.startsWith("<!--", start) || xml.startsWith("<![CDATA[", start)) {
      const comment = xml.startsWith("<!--", start);
      const content = start + (comment ? 4 : 9);
      const end = xml.indexOf(comment ? "-->" : "]]>", content);
      if (end === -1) break;
      if (!comment) parts?.push(xml.slice(content, end));
      offset = end + 3;
      continue;
    }
    const end = xml.indexOf(">", start + 1);
    if (end === -1) break;
    const tag = xml.slice(start + 1, end);
    const name = tag.trimEnd().toLowerCase();
    if (names.has(name)) parts = [];
    else {
      if (parts && name[0] === "/" && names.has(name.slice(1))) {
        const url = parts.join("").trim();
        if (url) yield url;
      }
      parts = undefined;
    }
    offset = end + 1;
  }

}

function sitemapRoot(xml: string): { root: string; prefix?: string } | undefined {
  // Skip XML declarations, stylesheet processing instructions and comments.
  const preamble = /\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->/y;
  let offset = 0;
  while (preamble.test(xml)) offset = preamble.lastIndex;
  const root = /<(?:([\w.-]+):)?(urlset|sitemapindex)(?=[\s/>])/iy;
  root.lastIndex = offset;
  const match = root.exec(xml);
  return match ? { root: match[2].toLowerCase(), prefix: match[1]?.toLowerCase() } : undefined;
}

/** Filter URLs matching API-relevant patterns */
function filterApiRelevantUrls(urls: string[]): string[] {
  return urls.filter((url) =>
    API_URL_PATTERNS.some((pattern) => pattern.test(url)),
  );
}

async function fetchSitemapBody(url: string, timeout?: number): Promise<
  { ok: true; body: string; url: string } | { ok: false; kind?: HttpErrorKind; incomplete?: boolean }
> {
  const response = await httpGetBytes(url, { timeout, maxBodyBytes: MAX_BODY_BYTES,
    headers: { Accept: "application/xml, text/xml, application/gzip, */*", "Accept-Encoding": "identity" } });
  if (!response.ok) return { ok: false, kind: response.error.kind, incomplete: unmeasured(response) };
  // Only a redirect moves a body off the URL that was requested.
  const finalUrl = response.redirects.length ? response.url : url;
  if (response.status === 206 || response.bodyIncomplete || response.headers["content-range"] !== undefined) {
    return { ok: false, incomplete: true };
  }
  try {
    if (response.body[0] === 0x1f && response.body[1] === 0x8b) {
      return { ok: true, url: finalUrl, body: gunzipSync(response.body, { maxOutputLength: MAX_DECOMPRESSED_BYTES }).toString("utf8") };
    }
    return { ok: true, url: finalUrl, body: new TextDecoder().decode(response.body) };
  } catch {
    return { ok: false, incomplete: true };
  }
}

// Public API
// ---------------------------------------------------------------------------

/**
 * Probe for XML sitemaps at standard paths and from robots.txt Sitemap directives.
 *
 * Detection strategy:
 * 1. Probe /sitemap.xml and /sitemap_index.xml
 * 2. Probe any sitemap URLs found in robots.txt (passed via robotsSitemapUrls; robotsSitemapsCut says the list may not be all of them)
 * 3. If a sitemap index is found, follow up to 3 child sitemaps
 * 4. Extract all URLs and filter API-relevant ones
 *
 * Returns discovered URLs for downstream use (OpenAPI candidate feeding).
 */
export async function checkSitemap(
  baseUrl: string,
  robotsSitemapUrls: string[],
  timeout?: number,
  robotsSitemapsCut = false,
): Promise<SitemapResult> {
  const id = "sitemap";
  const label = "XML Sitemap";

  // Deduplicate probe URLs: standard paths + robots.txt sitemaps
  const probeUrls = new Set<string>();
  for (const path of SITEMAP_PATHS) {
    probeUrls.add(new URL(path, baseUrl).href);
  }
  const base = new URL(baseUrl);
  let ignoredOrigins = 0;
  for (const raw of robotsSitemapUrls) {
    const url = parseReference(raw, baseUrl);
    if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) continue;
    if (!sameSiteOrigin(url, base)) { ignoredOrigins++; continue; }
    if (probeUrls.size < SITEMAP_PATHS.length + MAX_ROBOTS_SITEMAPS) probeUrls.add(url.href);
  }

  // Probe all sitemap URLs in parallel
  const probeUrlArray = [...probeUrls];
  const responses = await Promise.all(
    probeUrlArray.map((url) => fetchSitemapBody(url, timeout)),
  );

  const urls = new Set<string>();
  const sitemapPaths: string[] = [];
  const preferred = new Set<string>();
  const other = new Set<string>();
  let childSitemapsTotal = 0;
  let hasSameSiteChild = false;
  // A standard probe that redirects to its www twin can land on a robots.txt directive fetched in parallel.
  const read = new Set<string>();
  let truncatedUrls = false;
  let oversized = false;
  // A declaration lost to the cut could have been probed while the list it came from left a probe unused.
  let incomplete = robotsSitemapsCut && probeUrls.size < SITEMAP_PATHS.length + MAX_ROBOTS_SITEMAPS;
  let childFailed = 0;
  let childIndexes = 0;
  let hasIndex = false;

  function readUrls(body: string, prefix: string | undefined, index: boolean) {
    let count = 0;
    for (const raw of locations(body, prefix)) {
      const url = parseReference(raw);
      if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) continue;
      if (!sameSiteOrigin(url, base)) { ignoredOrigins++; continue; }
      if (index) {
        hasSameSiteChild = true;
        if (read.has(url.href)) continue;
        const children = /api|docs|reference|developer/i.test(url.pathname) ? preferred : other;
        if (children.has(url.href)) continue;
        // Repeated entries outside the sample can count again. Keeping every distinct URL would be unbounded.
        childSitemapsTotal++;
        if (children.size < MAX_CHILD_SITEMAPS) children.add(url.href);
      } else {
        if (++count > MAX_URLS_PER_SITEMAP) { truncatedUrls = true; break; }
        urls.add(url.href);
      }
    }
  }

  const topLevel = new Map<string, { body: string; prefix?: string; index: boolean }>();
  for (const [i, response] of responses.entries()) {
    if (!response.ok) {
      oversized ||= response.kind === "body_too_large";
      incomplete ||= response.incomplete === true;
      continue;
    }
    const sitemap = sitemapRoot(response.body);
    if (!sitemap) continue;
    read.add(response.url);
    read.add(probeUrlArray[i]);
    if (topLevel.has(response.url)) continue;
    sitemapPaths.push(new URL(probeUrlArray[i]).pathname);
    hasIndex ||= sitemap.root === "sitemapindex";
    topLevel.set(response.url, { body: response.body, prefix: sitemap.prefix, index: sitemap.root === "sitemapindex" });
  }
  for (const { body, prefix, index } of topLevel.values()) readUrls(body, prefix, index);
  const selected = [...preferred, ...other].slice(0, MAX_CHILD_SITEMAPS);
  const childResponses = await Promise.all(selected.map(url => fetchSitemapBody(url, timeout)));
  for (const child of childResponses) {
    if (!child.ok) { childFailed++; continue; }
    const sitemap = sitemapRoot(child.body);
    if (sitemap?.root === "urlset") readUrls(child.body, sitemap.prefix, false);
    else if (sitemap?.root === "sitemapindex") childIndexes++;
    else childFailed++;
  }

  const allUrls = [...urls];
  const apiRelevantUrls = filterApiRelevantUrls(allUrls);
  const truncated = truncatedUrls || childSitemapsTotal > selected.length || childIndexes > 0 || childFailed > 0;
  // A clipped URL names a different resource, so one longer than the sample bound is counted but not sampled.
  const reportedApiUrls = apiRelevantUrls.filter(url => url.length <= MAX_REPORTED_URL_LENGTH).slice(0, MAX_REPORTED_API_URLS);
  const data = { totalUrls: allUrls.length, apiRelevantUrls: reportedApiUrls, apiRelevantUrlsTotal: apiRelevantUrls.length,
    ...(reportedApiUrls.length < apiRelevantUrls.length ? { apiRelevantUrlsTruncated: true } : {}), sitemapPaths, childSitemapsTotal,
    childSitemapsFetched: selected.length, childSitemapsFailed: childFailed, nestedIndexesSkipped: childIndexes,
    ignoredCrossOrigin: ignoredOrigins, truncated, oversized };
  let check: Check;
  if (!sitemapPaths.length) {
    check = { id, label, status: incomplete ? "error" : "fail", data: { ...data, measured: !incomplete },
      detail: oversized ? "A sitemap candidate exceeded the size limit and could not be inspected"
        : incomplete ? "Sitemap discovery incomplete" : "No XML sitemap found" };
  } else if (!allUrls.length) {
    const detail = childFailed ? `Sitemap index found with ${childFailed} child sitemap(s) that failed to fetch`
      : hasIndex && !hasSameSiteChild ? "Sitemap index references no child sitemaps on this origin"
      : "Sitemap found but contains no inspected page URLs";
    check = { id, label, status: "partial", detail, data };
  } else {
    const note = apiRelevantUrls.length ? `, ${apiRelevantUrls.length} API-relevant` : "";
    check = { id, label, status: "pass", detail: `Sitemap found with ${allUrls.length}${truncated ? "+" : ""} URLs${note}`, data };
  }
  return { check, urls: allUrls, apiRelevantUrls };
}
