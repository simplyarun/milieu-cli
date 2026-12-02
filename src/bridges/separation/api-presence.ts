import { parseReference } from "../../utils/url.js";
import type { Check } from "../../core/types.js";
import { isMarkdownSource, markdownLinks, relatedHost, sourceDocument, type DiscoverySource } from "./published-routes.js";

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
): Check {
  const id = "api_presence";
  const label = "API Presence";
  const signals: string[] = [];
  if (openApiDetected) signals.push("OpenAPI spec");
  if (graphqlDetected) signals.push("GraphQL endpoint");
  const apiHeaders = API_HEADERS.filter(name => headers[name]?.trim());
  if (apiHeaders.length) signals.push(`API headers (${apiHeaders.join(", ")})`);

  const site = new URL(baseUrl);
  const apiLinks = new Set<string>();
  function record(url: URL | null) {
    if (!url || !["http:", "https:"].includes(url.protocol) || !relatedHost(url, site) ||
        !/^\/api(?:\/|\.|$)/i.test(url.pathname) || url.username || url.password) return;
    apiLinks.add(url.origin === site.origin ? url.pathname : url.origin + url.pathname);
  }
  for (const source of sources) {
    if (isMarkdownSource(source)) {
      for (const match of markdownLinks(source.content)) record(parseReference(match[2], source.url ?? baseUrl));
    } else {
      for (const url of (source.document ?? sourceDocument({ ...source, url: source.url ?? baseUrl })).links) record(url);
    }
  }
  if (apiLinks.size) signals.push("API links found");
  return signals.length
    ? { id, label, status: "pass", detail: "API presence detected: " + signals.join(", "), data: { signals, apiLinks: [...apiLinks], apiHeaders } }
    : { id, label, status: "fail", detail: "No API presence signals detected" };
}
