import { describe, it, expect, vi, beforeEach } from "vitest";
import { checkRobotsTxt } from "../robots-txt.js";
import { checkSitemap } from "../../standards/sitemap.js";
import { httpGet, httpGetBytes } from "../../../utils/http-client.js";
import type { HttpResponse } from "../../../core/types.js";

vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
  httpGetBytes: vi.fn(),
}));

const mockHttpGet = vi.mocked(httpGet);

function makeSuccess(
  body: string,
  headers: Record<string, string> = { "content-type": "text/plain" },
): HttpResponse {
  return {
    ok: true,
    url: "https://sub.example.com/robots.txt",
    status: 200,
    headers,
    body,
    redirects: [],
    durationMs: 50,
  };
}

function make404(): HttpResponse {
  return {
    ok: false,
    error: {
      kind: "http_error",
      message: "HTTP 404 Not Found",
      statusCode: 404,
      url: "https://sub.example.com/robots.txt",
    },
  };
}

describe("checkRobotsTxt", () => {
  beforeEach(() => mockHttpGet.mockReset());

  it("includes domain in detail on 404", async () => {
    mockHttpGet.mockResolvedValue(make404());
    const { check } = await checkRobotsTxt("https://sub.example.com");
    expect(check.status).toBe("partial");
    expect(check.detail).toBe("No robots.txt found at sub.example.com (HTTP 404)");
  });

  it("includes domain in detail when not a text file", async () => {
    mockHttpGet.mockResolvedValue(
      makeSuccess("<html>not robots</html>", { "content-type": "text/html" }),
    );
    const { check } = await checkRobotsTxt("https://sub.example.com");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("sub.example.com");
    expect(check.detail).toContain("per-origin");
  });

  it("includes domain in detail when no rules", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("# just a comment"));
    const { check } = await checkRobotsTxt("https://sub.example.com");
    expect(check.status).toBe("partial");
    expect(check.detail).toBe(
      "robots.txt at sub.example.com exists but has no rules",
    );
  });

  it("includes domain in detail on pass", async () => {
    mockHttpGet.mockResolvedValue(
      makeSuccess("User-agent: *\nDisallow: /private"),
    );
    const { check } = await checkRobotsTxt("https://sub.example.com");
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("sub.example.com");
  });

  it.each(["User-agent: *", "User-agent: *\nCrawl-delay: 10", "Crawl-delay: 10", "Host: example.com",
    "Clean-param: session", "Request-rate: 1/10s"])("reports a recognized file without access rules for %s", async body => {
    mockHttpGet.mockResolvedValue(makeSuccess(body));
    expect(await checkRobotsTxt("https://sub.example.com")).toMatchObject({ check: { status: "partial" }, parsed: { ruleCount: 0 } });
  });
  it("counts an empty Disallow as an access rule", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("User-agent: *\nDisallow:"));
    expect(await checkRobotsTxt("https://sub.example.com")).toMatchObject({ check: { status: "pass" }, parsed: { ruleCount: 1 } });
  });
  it("preserves the sitemap inventory when a group has no access rules", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("User-agent: *\nSitemap: /pages.xml"));
    const { check } = await checkRobotsTxt("https://sub.example.com");
    expect(check).toMatchObject({ status: "partial", data: { ruleCount: 0, sitemaps: ["https://sub.example.com/pages.xml"], sitemapsTotal: 1 } });
  });
});

describe("checkRobotsTxt under request-budget exhaustion", () => {
  it("reports error when the probe was denied", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false as const,
      error: { kind: "request_budget_exhausted" as const, message: "Scan request budget exhausted", url: "https://example.com/robots.txt" },
    });
    const result = await checkRobotsTxt("https://example.com");
    expect(result.check.status).toBe("error");
    expect(result.parsed).toBeNull();
  });
});

it.each([401, 403, 410, 503])("records robots.txt coverage for HTTP %s", async status => {
  mockHttpGet.mockResolvedValue({ ok: false, error: { kind: "http_error", statusCode: status, message: "HTTP " + status, url: "https://example.com/robots.txt" } });
  expect((await checkRobotsTxt("https://example.com")).coverage).toBe(status < 500 ? "absent" : "unavailable");
});

it.each(["text/html", "text/plain"])("rejects an HTML fallback served as %s", async type => {
  mockHttpGet.mockResolvedValue(makeSuccess("<title>Missing</title>\nAllow: /", { "content-type": type }));
  expect((await checkRobotsTxt("https://example.com")).coverage).toBe("unavailable");
});

it("keeps a rate-limited robots response unmeasured", async () => {
  mockHttpGet.mockResolvedValue({ ok: false, error: { kind: "bot_protected", statusCode: 429,
    message: "Rate limited", url: "https://example.com/robots.txt" } });
  expect((await checkRobotsTxt("https://example.com")).coverage).toBe("unavailable");
});

it("stores the first 32 sitemap declarations in file order, duplicates included", async () => {
  const long = "/" + "a".repeat(3000);
  const lines = Array.from({ length: 40 }, (_, i) => `Sitemap: /s${i}.xml\nSitemap: /s${i}.xml`);
  mockHttpGet.mockResolvedValue(makeSuccess(["User-agent: *", "Disallow: /private", "Sitemap: " + long, ...lines].join("\n")));
  const { check, parsed } = await checkRobotsTxt("https://sub.example.com");
  const hrefs = Array.from({ length: 80 }, (_, i) => `https://sub.example.com/s${i >> 1}.xml`);
  expect(check.status).toBe("pass");
  expect(check.data).toMatchObject({ ruleCount: 1, sitemaps: hrefs.slice(0, 32), sitemapsTotal: 81, sitemapsTruncated: true });
  // Bridge 2 receives every declaration in file order, including the long one it decides about.
  expect(parsed?.sitemaps).toEqual(["https://sub.example.com" + long, ...hrefs]);
});

it("keeps the stored sitemap list within the report budget for a large robots.txt", async () => {
  const lines = Array.from({ length: 30_000 }, (_, i) => `Sitemap: /sitemap-${i}.xml`);
  mockHttpGet.mockResolvedValue(makeSuccess("User-agent: *\nDisallow: /private\n" + lines.join("\n")));
  const { check } = await checkRobotsTxt("https://sub.example.com");
  expect(check.status).toBe("pass");
  expect(check.data).toMatchObject({ sitemapsTotal: 30_000, sitemapsTruncated: true });
  expect(JSON.stringify(check).length).toBeLessThan(16 * 1024);
});

it("records an untruncated sitemap list without a truncation flag", async () => {
  mockHttpGet.mockResolvedValue(makeSuccess("User-agent: *\nDisallow: /private\nSitemap: /a.xml\nSitemap: https://sub.example.com/a.xml"));
  const { check } = await checkRobotsTxt("https://sub.example.com");
  expect(check.data).toMatchObject({ sitemaps: ["https://sub.example.com/a.xml", "https://sub.example.com/a.xml"], sitemapsTotal: 2 });
  expect(check.data).not.toHaveProperty("sitemapsTruncated");
});

it("counts only the Sitemap lines it accepts", async () => {
  mockHttpGet.mockResolvedValue(makeSuccess(["User-agent: *", "Disallow: /private", "Sitemap: ftp://sub.example.com/a.xml",
    "Sitemap: https://user:secret@sub.example.com/a.xml", "Sitemap: https://sub.example.com/a b.xml", "Sitemap:", "Sitemap: /a.xml"].join("\n")));
  const { check, parsed } = await checkRobotsTxt("https://sub.example.com");
  expect(check.data).toMatchObject({ sitemaps: ["https://sub.example.com/a.xml"], sitemapsTotal: 1 });
  expect(check.data).not.toHaveProperty("sitemapsTruncated");
  expect(parsed?.sitemapsTotal).toBe(1);
});

it.each([32, 33])("stores at most 32 of %i sitemap declarations", async count => {
  const hrefs = Array.from({ length: count }, (_, i) => `https://sub.example.com/s${i}.xml`);
  mockHttpGet.mockResolvedValue(makeSuccess("User-agent: *\nDisallow: /private\n" + hrefs.map(href => "Sitemap: " + href).join("\n")));
  const { check } = await checkRobotsTxt("https://sub.example.com");
  expect(check.data).toMatchObject({ sitemaps: hrefs.slice(0, 32), sitemapsTotal: count });
  expect(check.data?.sitemapsTruncated).toBe(count > 32 ? true : undefined);
});

it("stores a 2048-character sitemap URL and flags a 2049-character one it leaves out", async () => {
  const href = (length: number) => "https://sub.example.com/" + "a".repeat(length - 24);
  mockHttpGet.mockResolvedValue(makeSuccess(`User-agent: *\nDisallow: /private\nSitemap: ${href(2049)}\nSitemap: ${href(2048)}`));
  const { check, parsed } = await checkRobotsTxt("https://sub.example.com");
  expect(href(2048)).toHaveLength(2048);
  expect(check.data).toMatchObject({ sitemaps: [href(2048)], sitemapsTotal: 2, sitemapsTruncated: true });
  expect(parsed?.sitemaps).toEqual([href(2049), href(2048)]);
});

it("lets Bridge 2 find the site's sitemap after more than 32 cross-origin declarations", async () => {
  const crossOrigin = [
    ...Array.from({ length: 40 }, (_, i) => `Sitemap: https://example-${i}.invalid/sitemap.xml`),
    ...Array.from({ length: 35 }, (_, i) => `Sitemap: http://sub.example.com/old-${i}.xml`),
    "Sitemap: https://example-0.invalid/sitemap.xml",
  ];
  mockHttpGet.mockResolvedValue(makeSuccess(["User-agent: *", "Disallow: /private", ...crossOrigin, "Sitemap: sitemaps/pages.xml"].join("\n")));
  const { parsed } = await checkRobotsTxt("https://sub.example.com");
  expect(parsed?.sitemaps).toHaveLength(77);
  expect(parsed?.sitemapsTotal).toBe(77);
  const urlset = '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://sub.example.com/a</loc></url></urlset>';
  vi.mocked(httpGetBytes).mockImplementation(async url => url === "https://sub.example.com/sitemaps/pages.xml"
    ? { ok: true, url, status: 200, headers: { "content-type": "application/xml" }, body: new TextEncoder().encode(urlset), redirects: [], durationMs: 5 }
    : { ok: false, error: { kind: "http_error", message: "HTTP 404", statusCode: 404, url } });
  const sitemap = await checkSitemap("https://sub.example.com", parsed?.sitemaps ?? []);
  expect(sitemap.check.status).toBe("pass");
  expect(sitemap.check.data).toMatchObject({ sitemapPaths: ["/sitemaps/pages.xml"], ignoredCrossOrigin: 76 });
});
