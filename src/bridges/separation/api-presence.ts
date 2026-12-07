import { parseReference, sameSiteOrigin } from "../../utils/url.js";
import type { Check } from "../../core/types.js";
import { HOME_LINKS_SIZE, isMarkdownSource, markdownLinks, relatedHost, sourceDocument, urlSample, type DiscoverySource } from "./published-routes.js";

const API_HEADERS = [
  "x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "x-api-key", "x-api-version",
  "ratelimit", "ratelimit-limit", "ratelimit-remaining", "ratelimit-reset",
];

export function checkApiPresence(
  openApiDetected: boolean,
  sources: DiscoverySource[],
  headers: Record<string, string>,
  graphqlDetected = false,
  baseUrl = "https://source.invalid/",
  scanUrl = baseUrl,
): Check {
  const id = "api_presence";
  const label = "API Presence";
  const signals: string[] = [];
  if (openApiDetected) signals.push("OpenAPI spec");
  if (graphqlDetected) signals.push("GraphQL endpoint");
  const apiHeaders = API_HEADERS.filter(name => headers[name]?.trim());
  if (apiHeaders.length) signals.push(`API headers (${apiHeaders.join(", ")})`);

  const site = new URL(baseUrl);
  const scan = new URL(scanUrl);
  const apiLinks = new Set<string>();
  // Markdown links are resolved where they stand, and a relative one under a long page URL records that URL's length:
  // 20,000 of them in an llms.txt of 220 KB once held 160 MB. Links past this many characters are not read.
  let room = HOME_LINKS_SIZE;
  function record(url: URL | null) {
    if (!url || !["http:", "https:"].includes(url.protocol) || !relatedHost(url, site) ||
        !/^\/api(?:\/|\.|$)/i.test(url.pathname) || url.username || url.password) return;
    const link = sameSiteOrigin(url, scan) ? url.pathname : url.origin + url.pathname;
    if (!apiLinks.has(link) && (room -= link.length + 64) >= 0) apiLinks.add(link);
  }
  for (const source of sources) {
    if (isMarkdownSource(source)) {
      for (const match of markdownLinks(source.content)) {
        if (room < 0) break;
        record(parseReference(match[2], source.url ?? baseUrl));
      }
    } else {
      for (const url of (source.document ?? sourceDocument({ ...source, url: source.url ?? baseUrl })).links) record(url);
    }
  }
  if (apiLinks.size) signals.push("API links found");
  return signals.length
    ? { id, label, status: "pass", detail: "API presence detected: " + signals.join(", "), data: { signals, ...urlSample("apiLinks", apiLinks), apiHeaders } }
    : { id, label, status: "fail", detail: "No API presence signals detected" };
}
