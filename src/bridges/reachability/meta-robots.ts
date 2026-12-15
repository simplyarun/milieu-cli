import type { Check, CheckStatus } from "../../core/types.js";
import { htmlElements } from "../../utils/html.js";
import { AI_CRAWLERS } from "./crawler-policy.js";

const AGENTS = new Set(["*", "robots", "googlebot", "bingbot", ...AI_CRAWLERS.map(c => c.userAgent)]);
const PARTIAL = new Set(["nofollow", "noarchive", "nosnippet", "noai", "noimageai"]);
const PARAMETERIZED = new Set(["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"]);
const URL_MARKERS = /[?#@]/;
type Directives = Map<string, { tokens: Set<string>; sample: Set<string> }>;
const restrictive = (token: string) => token === "noindex" || PARTIAL.has(token);

function collect(groups: Directives, value: string, agent: string, header: boolean): void {
  let scope = agent;
  // Commas and spaces can split credentials or query values across tokens. Score
  // the original field, but only sample known restrictions from such a field.
  const mayContainUrlParts = URL_MARKERS.test(value);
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
    const group = groups.get(key) ?? { tokens: new Set<string>(), sample: new Set<string>() };
    groups.set(key, group);
    const add = (token: string) => {
      group.tokens.add(token);
      if (group.sample.size < 32 && token.length <= 256 && (!mayContainUrlParts || restrictive(token))) {
        group.sample.add(token);
      }
    };
    if (PARAMETERIZED.has(directive.split(":", 1)[0].trim())) {
      add(directive);
      continue;
    }
    for (const [token] of directive.matchAll(/\S+/g)) {
      if (token === "none") {
        add("noindex");
        add("nofollow");
      } else {
        add(token);
      }
    }
  }
}

function evaluate(groups: Directives) {
  const global = groups.get("*");
  let status: CheckStatus = global?.tokens.has("noindex") ? "fail" : "pass";
  const restrictions: string[] = [];
  for (const [agent, { tokens }] of groups) {
    for (const value of tokens) {
      if (!restrictive(value)) continue;
      if (status === "pass") status = "partial";
      restrictions.push(agent === "*" ? value : agent + ": " + value);
    }
  }
  const directives = global ? [...global.sample] : [];
  const directivesTotal = global?.tokens.size ?? 0;
  const scoped = [...groups].filter(([agent]) => agent !== "*").map(([agent, { tokens, sample }]) =>
    ({ agent, total: tokens.size, kept: [...sample] }));
  return { status, restrictions, data: {
    directives, directivesTotal,
    ...(directives.length < directivesTotal && { directivesTruncated: true }),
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
  // A shortened header can invent a directive, e.g. "noindex?..." would become "noindex".
  const header = URL_MARKERS.test(raw) ? { raw: null, rawOmitted: true } : { raw };
  return { id: "x_robots_tag", label: "X-Robots-Tag Header", status, detail, data: { ...data, ...header } };
}
