import { parseReference } from "../../utils/url.js";
// RFC 9309 robots.txt parser and path matcher
// Pure logic, no I/O

export interface RobotsTxtResult {
  ruleCount: number;
  groups: RobotsGroup[];
  /** The Sitemap URLs from the start of the file, duplicates included, that fit SITEMAPS_LENGTH_BUDGET together. */
  sitemaps: string[];
  /** Every accepted Sitemap declaration, including those left out of sitemaps. */
  sitemapsTotal: number;
  /** Set when a declaration left out names a URL that sitemaps does not hold. Repeats of a kept URL lose nothing. */
  sitemapsCut?: true;
}

// Relative Sitemap lines resolved against a long robots.txt URL each become that long, so the
// retained list is bounded by total length rather than count to keep worker memory in check.
const SITEMAPS_LENGTH_BUDGET = 1_048_576;

export interface RobotsGroup {
  userAgents: string[];
  rules: RobotsRule[];
}

export interface RobotsRule {
  type: "allow" | "disallow";
  path: string;
}

/**
 * Parse raw robots.txt content into structured data.
 * Handles RFC 9309 edge cases: BOM, CRLF/CR/LF, comments,
 * case-insensitive directives, case-sensitive paths, group boundaries.
 */
export function parseRobotsTxt(content: string, documentUrl?: string): RobotsTxtResult {
  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  let sitemapsTotal = 0;
  let sitemapsLength = 0;
  let sitemapsFull = false;
  let sitemapsCut = false;
  let kept: Set<string> | undefined;

  // A UTF-8 BOM decoded under a declared Latin-1/windows-1252 charset arrives as "\u00EF\u00BB\u00BF".
  const text = content.replace(/^(?:\uFEFF|\u00EF\u00BB\u00BF)/, "");
  // 2. Split on CRLF, CR, or LF
  const lines = text.split(/\r\n|\r|\n/);

  let currentGroup: { userAgents: string[]; rules: RobotsRule[] } | null =
    null;

  for (const rawLine of lines) {
    // 3. Strip comments and trim
    const commentIdx = rawLine.indexOf("#");
    const line = (
      commentIdx >= 0 ? rawLine.substring(0, commentIdx) : rawLine
    ).trim();

    if (line === "") continue;

    // 4. Parse directive: split on first ':'
    const colonIdx = line.indexOf(":");
    if (colonIdx < 0) continue;

    const directive = line.substring(0, colonIdx).trim().toLowerCase();
    const value = line.substring(colonIdx + 1).trim();

    switch (directive) {
      case "user-agent": {
        const token = value.split(/[\s/]/, 1)[0].toLowerCase();
        const agents = /^(?:\*|[a-z_-]+)$/.test(token) ? [token] : [];
        // 6. If currentGroup has rules, start a new group
        if (currentGroup && currentGroup.rules.length > 0) {
          groups.push(currentGroup);
          currentGroup = { userAgents: agents, rules: [] };
        } else if (currentGroup) {
          // Consecutive User-agent lines = same group
          if (agents.length) currentGroup.userAgents.push(token);
        } else {
          currentGroup = { userAgents: agents, rules: [] };
        }
        break;
      }

      case "allow":
      case "disallow": {
        // 7. If no currentGroup, create one with empty userAgents
        if (!currentGroup) {
          currentGroup = { userAgents: [], rules: [] };
        }
        currentGroup.rules.push({ type: directive, path: value });
        break;
      }

      case "sitemap": {
        // 8. Sitemaps are not tied to any group
        if (!value || /[\s\\<>]/.test(value)) break;
        const url = parseReference(value, documentUrl);
        if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
          sitemapsTotal++;
          // Past the first URL that does not fit, a shorter one would follow a gap the sitemap check cannot see.
          sitemapsFull ||= sitemapsLength + url.href.length > SITEMAPS_LENGTH_BUDGET;
          if (sitemapsFull) {
            sitemapsCut ||= !(kept ??= new Set(sitemaps)).has(url.href);
            break;
          }
          sitemapsLength += url.href.length;
          sitemaps.push(url.href);
        }
        break;
      }

      default:
        // 9. Unknown directives: ignore
        break;
    }
  }

  // 10. Push final group
  if (currentGroup) {
    groups.push(currentGroup);
  }

  // 11. Calculate ruleCount
  const ruleCount = groups.reduce((sum, g) => sum + g.rules.length, 0);

  return {
    ruleCount,
    groups,
    sitemaps,
    sitemapsTotal,
    ...(sitemapsCut && { sitemapsCut: true as const }),
  };
}

// RFC 9309 compares paths by octet, with percent-encoded unreserved ASCII decoded.
function normalizePath(path: string): string {
  return path.replace(/%[a-fA-F0-9]{2}|[^\x00-\x7f]/gu, value => {
    if (!value.startsWith("%")) return encodeURIComponent(/[\uD800-\uDFFF]/u.test(value) ? "\uFFFD" : value);
    const character = String.fromCharCode(Number.parseInt(value.slice(1), 16));
    return /^[a-zA-Z0-9._~-]$/.test(character) ? character : value.toUpperCase();
  });
}

export function matchesPath(pattern: string, path: string): boolean {
  return matchesNormalizedPath(normalizePath(pattern), normalizePath(path.startsWith("/") ? path : "/" + path));
}

export function isAllowed(rules: RobotsRule[], path: string): boolean {
  const target = normalizePath(path.startsWith("/") ? path : "/" + path);
  let longest = -1;
  let allowed = true;
  for (const rule of rules) {
    if (!rule.path) continue;
    const pattern = normalizePath(rule.path);
    if (!matchesNormalizedPath(pattern, target)) continue;
    const length = pattern.replace(/%[A-F0-9]{2}/g, "x").length;
    if (length > longest || (length === longest && rule.type === "allow")) {
      longest = length;
      allowed = rule.type === "allow";
    }
  }
  return allowed;
}

/**
 * Check whether a robots.txt path pattern matches a given URL path.
 * Supports * wildcards and $ end anchor per RFC 9309.
 */
function matchesNormalizedPath(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const glob = anchored ? pattern.slice(0, -1) : pattern;
  const [prefix, ...parts] = glob.split("*");
  if (!parts.length) return anchored ? path === prefix : path.startsWith(prefix);
  if (!path.startsWith(prefix)) return false;

  // Consume literal segments in order. Only a trailing $ anchors the suffix.
  const suffix = anchored ? parts.pop()! : "";
  const limit = path.length - suffix.length;
  if (!path.endsWith(suffix) || prefix.length > limit) return false;
  let offset = prefix.length;
  for (const part of parts) {
    if (!part) continue;
    const index = path.indexOf(part, offset);
    if (index < 0 || index + part.length > limit) return false;
    offset = index + part.length;
  }
  return true;
}
