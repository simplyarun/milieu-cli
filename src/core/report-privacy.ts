import type { ReportDiff } from "./diff.js";
import type { ScanResult } from "./types.js";

/**
 * Evidence includes relative references, mailto links, and URLs embedded in
 * prose. A query can contain spaces, punctuation or a second URL. Stop at
 * the first delimiter instead of guessing where a secret ends. Preserve a
 * leading Markdown heading marker from llms.txt.
 */
export function redactReportText(text: string, field?: string): string {
  const start = field === "firstLine" ? /^#+\s/.exec(text)?.[0].length ?? 0 : 0;
  const end = text.slice(start).search(/[?#]/);
  const visible = end < 0 ? text : text.slice(0, start + end);
  if (!visible.includes("@")) return visible;
  // A second // inside a path does not introduce a new authority. Avoid
  // changing scoped package names and versioned paths that contain @.
  return visible.replace(/(?<![\w.%/\\-])(https?:[\\/]*|[\\/]{2,})([^\\/]*)/gi, (match, prefix: string, rest: string, offset: number) => {
    const at = rest.lastIndexOf("@");
    if (at < 0) return match;
    // Text can contain a bare host followed by a separate contact email.
    // Neither raw usernames nor passwords necessarily end at whitespace.
    const space = rest.search(/\s/);
    if (offset > 0 && space > 0 && space < at && !rest.slice(space, at).includes(":") &&
        /^(?:[\w.-]+\.[\w-]+|localhost|\[[\da-f:]+\])(?::\d+)?$/i.test(rest.slice(0, space))) {
      return match;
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
  function visit(value: unknown, field?: string): unknown {
    if (typeof value === "string") {
      const visible = redactReportText(value, field);
      // A shortened identifier from a legacy file must not become a known
      // check or a trusted-looking version in the Markdown renderer.
      return visible !== value && (field === "checkId" || field === "version") ? "redacted" : visible;
    }
    if (Array.isArray(value)) return value.map(item => visit(item));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, key)]));
  }
  return visit(report) as T;
}
