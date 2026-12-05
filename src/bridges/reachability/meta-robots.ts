import type { Check, CheckStatus } from "../../core/types.js";
import { htmlElements } from "../../utils/html.js";
import { AI_CRAWLERS } from "./crawler-policy.js";

const AGENTS = new Set(["*", "robots", "googlebot", "bingbot", ...AI_CRAWLERS.map(c => c.userAgent)]);
const PARTIAL = new Set(["nofollow", "noarchive", "nosnippet", "noai", "noimageai"]);
const PARAMETERIZED = new Set(["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"]);
type Directives = Map<string, Set<string>>;

function collect(groups: Directives, value: string, agent: string, header: boolean): void {
  let scope = agent;
  // A weekday and calendar date in unavailable_after can be separated by a comma.
  for (const part of value.toLowerCase().split(/,(?![ \t]*\d{1,2}[ \t]+[a-z]{3}\b)/i)) {
    let directive = part.trim();
    const prefix = /^([\w.*-]+)\s*:/.exec(directive);
    if (header && prefix && !PARAMETERIZED.has(prefix[1])) {
      scope = prefix[1];
      directive = directive.slice(prefix[0].length).trim();
    }
    if (!directive || !AGENTS.has(scope)) continue;
    const key = scope === "robots" ? "*" : scope;
    const set = groups.get(key) ?? new Set<string>();
    groups.set(key, set);
    if (PARAMETERIZED.has(directive.split(":", 1)[0].trim())) {
      set.add(directive);
      continue;
    }
    for (const [token] of directive.matchAll(/\S+/g)) {
      if (token === "none") {
        set.add("noindex");
        set.add("nofollow");
      } else {
        set.add(token);
      }
    }
  }
}

function evaluate(groups: Directives) {
  const global = groups.get("*");
  let status: CheckStatus = global?.has("noindex") ? "fail" : "pass";
  const restrictions: string[] = [];
  for (const [agent, values] of groups) {
    for (const value of values) {
      if (value !== "noindex" && !PARTIAL.has(value)) continue;
      if (status === "pass") status = "partial";
      restrictions.push(agent === "*" ? value : agent + ": " + value);
    }
  }
  // Status uses every token; the report keeps the first 32 of each scope, leaving out over-long tokens.
  const sample = (values: Set<string>) => {
    const kept: string[] = [];
    for (const value of values) {
      if (kept.length === 32) break;
      if (value.length <= 256) kept.push(value);
    }
    return kept;
  };
  const directives = sample(global ?? new Set());
  const scoped = [...groups].filter(([agent]) => agent !== "*").map(([agent, values]) => ({ agent, total: values.size, kept: sample(values) }));
  return { status, restrictions, data: {
    directives, directivesTotal: global?.size ?? 0,
    ...(directives.length < (global?.size ?? 0) && { directivesTruncated: true }),
    ...(scoped.length && {
      scopedDirectives: Object.fromEntries(scoped.map(scope => [scope.agent, scope.kept])),
      scopedDirectivesTotal: Object.fromEntries(scoped.map(scope => [scope.agent, scope.total])),
      ...(scoped.some(scope => scope.kept.length < scope.total) && { scopedDirectivesTruncated: true }),
    }),
  } };
}

export function checkMetaRobots(html: string): Check {
  const groups: Directives = new Map();
  for (const element of htmlElements(html)) {
    if (element.tagName === "body") break;
    if (element.tagName !== "meta") continue;
    const name = element.attrs.find(attr => attr.name === "name")?.value.toLowerCase().trim();
    const content = element.attrs.find(attr => attr.name === "content")?.value;
    if (content && name && AGENTS.has(name)) collect(groups, content, name, false);
  }
  const { status, restrictions, data } = evaluate(groups);
  const detail = status === "pass" ? "No restrictive meta robots tags found" :
    `Restrictive meta robots directives found: ${restrictions.join(", ")}`;
  return { id: "meta_robots", label: "Meta Robots Tags", status, detail, data };
}

export function checkXRobotsTag(headers: Record<string, string>): Check {
  const raw = headers["x-robots-tag"] ?? "";
  const groups: Directives = new Map();
  collect(groups, raw, "*", true);
  const { status, restrictions, data } = evaluate(groups);
  const detail = !raw ? "No X-Robots-Tag header" :
    status === "pass" ? "X-Robots-Tag header present with no restrictive directives" :
      `X-Robots-Tag contains restrictive directives: ${restrictions.join(", ")}`;
  return { id: "x_robots_tag", label: "X-Robots-Tag Header", status, detail, data: { ...data, raw } };
}
