import { Response } from "undici";
import { describe, it, expect } from "vitest";
import { readBodyStream } from "../../../utils/response-body.js";
import {
  parseRobotsTxt,
  matchesPath,
  isAllowed,
} from "../robots-parser.js";
import { MAX_URL_LENGTH } from "../../../utils/url.js";

describe("parseRobotsTxt", () => {
  it("returns empty result for empty string", () => {
    const result = parseRobotsTxt("");
    expect(result).toEqual({
      ruleCount: 0,
      groups: [],
      sitemaps: [],
      sitemapsTotal: 0,
    });
  });

  it("parses single group with Disallow: /", () => {
    const result = parseRobotsTxt("User-agent: *\nDisallow: /");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].userAgents).toEqual(["*"]);
    expect(result.groups[0].rules).toEqual([
      { type: "disallow", path: "/" },
    ]);
    expect(result.ruleCount).toBe(1);
  });

  it("strips UTF-8 BOM", () => {
    const result = parseRobotsTxt("\uFEFFUser-agent: *\nDisallow: /");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].userAgents).toEqual(["*"]);
  });

  it("strips a UTF-8 BOM read under a declared ISO-8859-1 charset", async () => {
    const response = new Response(Buffer.from("\uFEFFUser-agent: *\nDisallow: /"), { headers: { "content-type": "text/plain; charset=iso-8859-1" } });
    const result = parseRobotsTxt((await readBodyStream(response, 1024, new AbortController().signal)).body);
    expect(result.groups).toEqual([{ userAgents: ["*"], rules: [{ type: "disallow", path: "/" }] }]);
  });

  it("handles CRLF line endings", () => {
    const result = parseRobotsTxt("User-agent: *\r\nDisallow: /\r\n");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].rules).toHaveLength(1);
  });

  it("handles CR-only line endings", () => {
    const result = parseRobotsTxt("User-agent: *\rDisallow: /");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].rules).toHaveLength(1);
  });

  it("strips comments", () => {
    const result = parseRobotsTxt(
      "User-agent: * # all bots\nDisallow: /secret # hidden",
    );
    expect(result.groups[0].userAgents).toEqual(["*"]);
    expect(result.groups[0].rules[0].path).toBe("/secret");
  });

  it("handles case-insensitive directives", () => {
    const result = parseRobotsTxt("user-agent: *\ndisallow: /foo");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].rules[0].path).toBe("/foo");
  });

  it("preserves case-sensitive paths", () => {
    const result = parseRobotsTxt("User-agent: *\nDisallow: /Foo");
    expect(result.groups[0].rules[0].path).toBe("/Foo");
  });

  it("handles empty Disallow", () => {
    const result = parseRobotsTxt("User-agent: *\nDisallow:");
    expect(result.groups[0].rules).toEqual([
      { type: "disallow", path: "" },
    ]);
  });

  it("groups consecutive User-agent lines into one group", () => {
    const result = parseRobotsTxt(
      "User-agent: GPTBot\nUser-agent: ClaudeBot\nDisallow: /",
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].userAgents).toEqual(["gptbot", "claudebot"]);
    expect(result.groups[0].rules).toHaveLength(1);
  });

  it("creates new group at group boundary", () => {
    const result = parseRobotsTxt(
      "User-agent: a\nDisallow: /x\nUser-agent: b\nDisallow: /y",
    );
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0].userAgents).toEqual(["a"]);
    expect(result.groups[0].rules).toEqual([{ type: "disallow", path: "/x" }]);
    expect(result.groups[1].userAgents).toEqual(["b"]);
    expect(result.groups[1].rules).toEqual([{ type: "disallow", path: "/y" }]);
  });

  it("extracts Sitemap lines", () => {
    const result = parseRobotsTxt(
      "Sitemap: https://example.com/sitemap.xml",
    );
    expect(result.sitemaps).toEqual(["https://example.com/sitemap.xml"]);
  });

  it("ignores unknown directives", () => {
    const result = parseRobotsTxt(
      "User-agent: *\nCrawl-delay: 10\nDisallow: /",
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].rules).toHaveLength(1);
  });

  it("counts rules across all groups", () => {
    const result = parseRobotsTxt(
      "User-agent: a\nDisallow: /x\nAllow: /y\nUser-agent: b\nDisallow: /z",
    );
    expect(result.ruleCount).toBe(3);
  });

  it("parses Allow rules", () => {
    const result = parseRobotsTxt(
      "User-agent: *\nDisallow: /\nAllow: /public",
    );
    expect(result.groups[0].rules).toEqual([
      { type: "disallow", path: "/" },
      { type: "allow", path: "/public" },
    ]);
  });

  it("handles multiple sitemaps", () => {
    const result = parseRobotsTxt(
      "Sitemap: https://a.com/s1.xml\nSitemap: https://a.com/s2.xml",
    );
    expect(result.sitemaps).toHaveLength(2);
  });

  it("handles whitespace around colon in directive", () => {
    const result = parseRobotsTxt("User-agent : *\nDisallow : /secret");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].userAgents).toEqual(["*"]);
    expect(result.groups[0].rules).toEqual([
      { type: "disallow", path: "/secret" },
    ]);
  });

  it("handles blank lines between groups", () => {
    const result = parseRobotsTxt(
      "User-agent: a\nDisallow: /x\n\n\nUser-agent: b\nDisallow: /y",
    );
    expect(result.groups).toHaveLength(2);
    expect(result.groups[0].userAgents).toEqual(["a"]);
    expect(result.groups[1].userAgents).toEqual(["b"]);
  });

  it("handles comment-only lines between directives", () => {
    const result = parseRobotsTxt(
      "User-agent: *\n# Block the secret\nDisallow: /secret",
    );
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].rules).toHaveLength(1);
    expect(result.groups[0].rules[0].path).toBe("/secret");
  });

  it("handles very long robots.txt with 50+ rules", () => {
    const lines = ["User-agent: *"];
    for (let i = 0; i < 50; i++) {
      lines.push(`Disallow: /path-${i}`);
    }
    const result = parseRobotsTxt(lines.join("\n"));
    expect(result.ruleCount).toBe(50);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].rules).toHaveLength(50);
  });

  it("handles rules without preceding User-agent", () => {
    const result = parseRobotsTxt("Disallow: /orphan");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].userAgents).toEqual([]);
    expect(result.groups[0].rules).toEqual([
      { type: "disallow", path: "/orphan" },
    ]);
  });

  it("handles consecutive Sitemap lines mixed with groups", () => {
    const result = parseRobotsTxt(
      "Sitemap: https://a.com/s.xml\nUser-agent: *\nDisallow: /\nSitemap: https://b.com/s.xml",
    );
    expect(result.sitemaps).toEqual([
      "https://a.com/s.xml",
      "https://b.com/s.xml",
    ]);
    expect(result.groups).toHaveLength(1);
  });

  it("handles mixed case Sitemap directive", () => {
    const result = parseRobotsTxt(
      "SITEMAP: https://example.com/sitemap.xml",
    );
    expect(result.sitemaps).toEqual(["https://example.com/sitemap.xml"]);
  });

  it("handles tab characters as whitespace in values", () => {
    const result = parseRobotsTxt("User-agent:\t*\nDisallow:\t/path");
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].userAgents).toEqual(["*"]);
    expect(result.groups[0].rules).toEqual([
      { type: "disallow", path: "/path" },
    ]);
  });
});

describe("matchesPath", () => {
  it("matches root path against root", () => {
    expect(matchesPath("/", "/")).toBe(true);
  });

  it("matches root as prefix", () => {
    expect(matchesPath("/", "/foo")).toBe(true);
  });

  it("matches exact path", () => {
    expect(matchesPath("/foo", "/foo")).toBe(true);
  });

  it("does not match different path", () => {
    expect(matchesPath("/foo", "/bar")).toBe(false);
  });

  it("matches wildcard pattern", () => {
    expect(matchesPath("/foo*bar", "/fooxbar")).toBe(true);
  });

  it("matches $ anchor at end", () => {
    expect(matchesPath("/foo$", "/foo")).toBe(true);
  });

  it("does not match with $ anchor when path continues", () => {
    expect(matchesPath("/foo$", "/foobar")).toBe(false);
  });

  it("empty pattern matches anything", () => {
    expect(matchesPath("", "/anything")).toBe(true);
  });

  it("handles literal dollar signs, multiple stars and overlapping end segments", () => {
    expect(matchesPath("/prices/$5", "/prices/$5/item")).toBe(true);
    expect(matchesPath("/a**b$", "/ab")).toBe(true);
    expect(matchesPath("/abc*bc$", "/abc")).toBe(false);
  });

  it("matches prefix paths", () => {
    expect(matchesPath("/a/b", "/a/b/c")).toBe(true);
  });

  it("matches wildcard in middle of path", () => {
    expect(matchesPath("/foo/*/bar", "/foo/anything/bar")).toBe(true);
  });

  it("matches multiple wildcards", () => {
    expect(matchesPath("/a/*/b/*", "/a/x/b/y")).toBe(true);
  });

  it("matches file extension wildcard", () => {
    expect(matchesPath("/*.json", "/data.json")).toBe(true);
  });

  it("matches file extension wildcard with $ anchor", () => {
    expect(matchesPath("/*.json$", "/data.json")).toBe(true);
    expect(matchesPath("/*.json$", "/data.json/extra")).toBe(false);
  });

  it("matches path with query string", () => {
    expect(matchesPath("/search", "/search?q=test")).toBe(true);
  });

  it("does not match when pattern has more segments", () => {
    expect(matchesPath("/a/b/c", "/a/b")).toBe(false);
  });
});

describe("path rule precedence", () => {
  const rules = parseRobotsTxt("User-agent: *\nDisallow: /\nAllow: /docs\nDisallow: /docs/private").groups[0].rules;
  it.each([["/", false], ["/docs/help", true], ["/docs/private/items", false], ["/d%6Fcs", true]])(
    "uses the longest matching path for %s", (path, allowed) => expect(isAllowed(rules, String(path))).toBe(allowed),
  );
  it("normalizes non-ASCII octets while preserving encoded delimiters", () => {
    expect(matchesPath("/caf%C3%A9", "café")).toBe(true);
    expect(matchesPath("/x%2fy", "/x/y")).toBe(false);
  });
});

it("resolves relative sitemap declarations and discards malformed or non-HTTP destinations", () => {
  const body = ["Sitemap:", "Sitemap: not a URL", "Sitemap: ftp://example.org/file", "Sitemap: https://user@example.org/map",
    "Sitemap: /docs/sitemap.xml", "Sitemap: HTTPS://EXAMPLE.ORG/site.xml"].join("\n");
  expect(parseRobotsTxt(body, "https://example.com/robots.txt").sitemaps).toEqual([
    "https://example.com/docs/sitemap.xml", "https://example.org/site.xml",
  ]);
});

it("uses the product token from versioned agents and isolates malformed groups", () => {
  const body = "User-agent: GPTBot/1.0\nAllow: /\nUser-agent: invalid?token\nDisallow: /";
  expect(parseRobotsTxt(body).groups).toEqual([
    { userAgents: ["gptbot"], rules: [{ type: "allow", path: "/" }] },
    { userAgents: [], rules: [{ type: "disallow", path: "/" }] },
  ]);
});

it.each(["K", "ſ"])("matches %s only by its own UTF-8 octets", value => {
  expect(matchesPath("/" + value, "/" + encodeURIComponent(value))).toBe(true);
  expect(matchesPath("/" + value, "/" + value.normalize("NFKC"))).toBe(false);
});

it("keeps every sitemap declaration in file order, duplicates included", () => {
  const body = Array.from({ length: 50 }, (_, i) => `Sitemap: /s${i % 40}.xml`).join("\n");
  const result = parseRobotsTxt(body, "https://example.com/robots.txt");
  expect(result.sitemaps).toEqual(Array.from({ length: 50 }, (_, i) => `https://example.com/s${i % 40}.xml`));
  expect(result.sitemapsTotal).toBe(50);
});

it("keeps the sitemaps that fit a total length budget up to the first that does not, and counts them all", () => {
  const href = (length: number) => "https://example.com/" + "a".repeat(length - 20);
  const parse = (urls: string[]) => parseRobotsTxt(urls.map(url => "Sitemap: " + url).join("\n"));
  // 127 URLs of the maximum length leave 8192 characters of the 1,048,576 budget.
  const full = Array.from({ length: 127 }, () => href(MAX_URL_LENGTH));
  const exact = parse([...full, href(8092), href(100), href(21)]);
  expect(exact.sitemaps).toEqual([...full, href(8092), href(100)]);
  expect(exact.sitemaps.join("")).toHaveLength(1_048_576);
  expect(exact.sitemapsTotal).toBe(130);
  expect(exact.sitemapsCut).toBe(true);
  expect(parse([...full, href(8092), href(100)]).sitemapsCut).toBeUndefined();
  // The list is a prefix of the file. A later URL that would fit is left out too, so no kept one follows a gap.
  const cut = parse([...full, href(8092), href(101), href(100), href(21)]);
  expect(cut.sitemaps).toEqual([...full, href(8092)]);
  expect(cut.sitemapsTotal).toBe(131);
});

it("reports a cut only when a Sitemap URL it left out is not one it kept", () => {
  // Each line resolves to a URL as long as the one robots.txt was served from: 200 of them outgrow the retained list.
  const documentUrl = "https://example.com/" + "p".repeat(MAX_URL_LENGTH - 64) + "/robots.txt";
  const repeats = "Sitemap: same.xml\n".repeat(200);
  const repeated = parseRobotsTxt(repeats, documentUrl);
  expect(repeated.sitemapsTotal).toBe(200);
  expect(repeated.sitemaps.length).toBeLessThan(200);
  // Every line left out names the sitemap the retained ones already name.
  expect(repeated.sitemapsCut).toBeUndefined();
  expect(parseRobotsTxt(repeats + "Sitemap: other.xml\n", documentUrl).sitemapsCut).toBe(true);
  expect(parseRobotsTxt(repeats + "Sitemap: other.xml\n" + repeats, documentUrl).sitemapsCut).toBe(true);
  expect(parseRobotsTxt("Sitemap: https://example.com/a.xml\nSitemap: https://example.com/a.xml").sitemapsCut).toBeUndefined();
  // A repeat of any kept URL loses nothing, not only a repeat of the first.
  const two = "Sitemap: first.xml\n".repeat(60) + "Sitemap: second.xml\n".repeat(140);
  expect(parseRobotsTxt(two, documentUrl)).toMatchObject({ sitemapsTotal: 200 });
  expect(new Set(parseRobotsTxt(two, documentUrl).sitemaps).size).toBe(2);
  expect(parseRobotsTxt(two, documentUrl).sitemapsCut).toBeUndefined();
  expect(parseRobotsTxt(two + "Sitemap: first.xml\n", documentUrl).sitemapsCut).toBeUndefined();
  expect(parseRobotsTxt(two + "Sitemap: third.xml\n", documentUrl).sitemapsCut).toBe(true);
});

it("bounds the sitemaps retained from short relative lines in a robots.txt at a long URL", () => {
  const documentUrl = "https://example.com/" + "p".repeat(MAX_URL_LENGTH - 64) + "/robots.txt";
  const body = Array.from({ length: 30_000 }, (_, i) => "Sitemap: s" + i).join("\n");
  const result = parseRobotsTxt(body, documentUrl);
  expect(result.sitemapsTotal).toBe(30_000);
  expect(result.sitemaps[0]).toBe(documentUrl.slice(0, -"robots.txt".length) + "s0");
  expect(result.sitemaps.join("").length).toBeLessThanOrEqual(1_048_576);
  expect(result.sitemaps.length).toBeLessThan(200);
});
