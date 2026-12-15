import type { ReportDiff } from "./diff.js";
import type { ScanResult } from "./types.js";

/**
 * Evidence includes relative references, mailto links, and URLs embedded in
 * prose. A query can contain spaces, punctuation or a second URL. Stop at
 * the first delimiter instead of guessing where a secret ends. Preserve a
 * leading Markdown heading marker from llms.txt.
 */
export function redactReportText(text: string): string {
  const start = /^#+\s/.exec(text)?.[0].length ?? 0;
  const end = text.slice(start).search(/[?#]/);
  const visible = end < 0 ? text : text.slice(0, start + end);
  if (!visible.includes("@")) return visible;
  // Drop userinfo through the last @ in each authority. Handle scheme-relative
  // and backslash forms as well. Keep ordinary emails and scoped package paths.
  return visible.replace(/(https?:[\\/]*|[\\/]{2,})([^\\/]*)/gi, (match, prefix: string, rest: string) => {
    const at = rest.lastIndexOf("@");
    if (at < 0) return match;
    // A raw password can contain whitespace. If the first word looks like
    // a host followed by prose, leave any later contact email alone.
    const space = rest.search(/\s/);
    if (space >= 0 && space < at && !rest.slice(0, space).includes(":")) {
      return prefix + rest.slice(rest.lastIndexOf("@", space) + 1);
    }
    return prefix + rest.slice(at + 1);
  });
}

/**
 * Only walk scanner-created, bounded output. Bridge results contain nested
 * lists as well as free text. Never change the evidence used for discovery,
 * scoring, or checking the identities of resources in historical reports.
 */
export function redactReport<T extends ScanResult | ReportDiff>(report: T): T {
  function visit(value: unknown): unknown {
    if (typeof value === "string") return redactReportText(value);
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
  }
  return visit(report) as T;
}
