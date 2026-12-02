import type { Check } from "../../core/types.js";
import { isMarkdownSource, markdownLinks, sourceDocument, type DiscoverySource } from "./published-routes.js";

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/** Structured signals passed from upstream bridges */
export interface WebhookDetectionOptions {
  /** HTTP response headers from the homepage (for WebSub rel="hub") */
  pageHeaders?: Record<string, string>;
  /** OpenAPI 3.1+ top-level `webhooks` key detected in spec */
  openApiHasWebhooks?: boolean;
  /** OpenAPI 3.0+ `callbacks` detected in any spec operation */
  openApiHasCallbacks?: boolean;
}

/** Patterns for Standard Webhooks and CloudEvents header references in content */
const BEHAVIORAL_PATTERNS: { pattern: RegExp; signal: string }[] = [
  // Standard Webhooks headers (https://standardwebhooks.com)
  { pattern: /webhook-id/i, signal: "standard webhooks headers" },
  { pattern: /webhook-timestamp/i, signal: "standard webhooks headers" },
  { pattern: /webhook-signature/i, signal: "standard webhooks headers" },
  { pattern: /whsec_/i, signal: "standard webhooks secret" },
  // CloudEvents HTTP Webhook headers (https://github.com/cloudevents/spec)
  { pattern: /WebHook-Request-Origin/i, signal: "cloudevents webhook" },
  { pattern: /WebHook-Allowed-Origin/i, signal: "cloudevents webhook" },
];

function headerOffersHub(header: string): boolean {
  const target = /[ \t]*<[^<>]*>[ \t]*/y;
  // Parameter names are RFC 7230 tokens, which admits RFC 8288 extended names such as title*.
  const parameter = /;[ \t]*([!#$%&'*+.^`|~\w-]+)(?:[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|([^,;\s]+)))?[ \t]*/y;
  let offset = 0;
  while (offset < header.length) {
    target.lastIndex = offset;
    if (!target.exec(header)) return false;
    offset = target.lastIndex;
    while (header[offset] === ";") {
      parameter.lastIndex = offset;
      const match = parameter.exec(header);
      if (!match) return false;
      offset = parameter.lastIndex;
      if (match[1].toLowerCase() === "rel" &&
          (match[2] ?? match[3] ?? "").toLowerCase().split(/\s+/).includes("hub")) return true;
    }
    if (header[offset] !== ",") break;
    offset++;
  }
  return false;
}

export function checkWebhookSupport(sources: DiscoverySource[], options: WebhookDetectionOptions = {}): Check {
  const signals = new Set<string>();
  const origins = new Set<string>();
  function add(signal: string, source: string) {
    signals.add(signal);
    origins.add(source);
  }
  if (options.openApiHasWebhooks) add("openapi webhooks", "openapi spec");
  if (options.openApiHasCallbacks) add("openapi callbacks", "openapi spec");
  if (headerOffersHub(options.pageHeaders?.link ?? "")) add("websub hub", "http headers");

  for (const source of sources) {
    const markdown = isMarkdownSource(source);
    const doc = markdown ? undefined : sourceDocument(source);
    for (const signal of doc?.webhookSignals ?? []) add(signal, source.source);
    const visible = doc ? doc.text : source.content;
    for (const { pattern, signal } of BEHAVIORAL_PATTERNS) {
      if (pattern.test(visible)) add(signal, source.source);
    }
    if (!markdown) continue;
    if (/^#{1,6}[ \t][^\r\n]*webhook/im.test(visible)) add("webhook heading (markdown)", source.source);
    for (const [, label, href] of markdownLinks(visible)) {
      if (/webhook/i.test(label) || /webhook/i.test(href)) add("webhook link (markdown)", source.source);
    }
    for (const [path] of visible.matchAll(/["'](?:\/|\\u002f)[^"'\s]{0,2048}["']/gi)) {
      if (/webhook/i.test(path)) add("webhook path", source.source);
    }
  }
  const id = "webhook_support";
  const label = "Webhook Support";
  if (!signals.size) return { id, label, status: "fail", detail: "No webhook support signals detected" };
  return { id, label, status: "pass", detail: `Webhook support detected in ${[...origins].join(", ")}: ${[...signals].join(", ")}`,
    data: { signals: [...signals], sources: [...origins] } };
}
