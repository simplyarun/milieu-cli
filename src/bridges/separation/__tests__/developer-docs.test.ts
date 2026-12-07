import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpSuccess, HttpFailure } from "../../../core/types.js";

// Mock httpGet before importing the module under test
vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
}));

import * as html from "../../../utils/html.js";
import { inspectableDoc } from "../docs-discovery.js";
import { checkSdkReferences } from "../sdk-references.js";
import { checkWebhookSupport } from "../webhook-support.js";
import { linkedDocWasFetched } from "../published-routes.js";
import { discoveryGuidance } from "../../../render/discovery-guidance.js";
import { checkDeveloperDocs } from "../developer-docs.js";
import { httpGet } from "../../../utils/http-client.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const guide = "<h1>API quickstart</h1><p>Install the SDK to make your first request.</p>";

function makeSuccess(url: string, body = guide): HttpSuccess {
  return {
    ok: true,
    url,
    status: 200,
    headers: { "content-type": "text/html" },
    body,
    redirects: [],
    durationMs: 10,
  };
}

function makeFailure(url: string): HttpFailure {
  return {
    ok: false,
    error: { kind: "http_error", statusCode: 404, message: "HTTP 404 Not Found", url },
  };
}

function mockAllProbesFail(): void {
  vi.mocked(httpGet).mockImplementation(async (url: string) =>
    makeFailure(url),
  );
}

function mockProbePass(path: string, body = guide): void {
  vi.mocked(httpGet).mockImplementation(async (url: string) => {
    const urlPath = new URL(url).pathname;
    if (urlPath === path) return makeSuccess(url, body);
    return makeFailure(url);
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("checkDeveloperDocs", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns id 'developer_docs' and label 'Developer Documentation'", async () => {
    mockAllProbesFail();
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(check.id).toBe("developer_docs");
    expect(check.label).toBe("Developer Documentation");
  });

  it("returns pass when /docs probe returns ok:true", async () => {
    mockProbePass("/docs");
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/docs");
  });

  it("returns pass when /developers probe returns ok:true", async () => {
    mockProbePass("/developers");
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/developers");
  });

  it("returns pass when /developer probe returns ok:true", async () => {
    mockProbePass("/developer");
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/developer");
  });

  it("returns pass when /api/docs probe returns ok:true", async () => {
    mockProbePass("/api/docs");
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/api/docs");
  });

  it("returns pass when /documentation probe returns ok:true", async () => {
    mockProbePass("/documentation");
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/documentation");
  });

  it("returns pass when all probes fail but HTML contains link to /docs", async () => {
    mockAllProbesFail();
    const html = '<a href="/docs/getting-started">Documentation</a>';
    const { check } = await checkDeveloperDocs(
      "https://example.com",
      html,
      5000,
    );
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/docs");
  });

  it("returns pass when all probes fail but HTML contains link to /developers", async () => {
    mockAllProbesFail();
    const html = '<a href="/developers/api">Developer Portal</a>';
    const { check } = await checkDeveloperDocs(
      "https://example.com",
      html,
      5000,
    );
    expect(check.status).toBe("pass");
    expect(check.data?.paths).toContain("/developers");
  });

  it("recognizes relative and off-site links by pathname", async () => {
    mockAllProbesFail();
    const html = '<a HREF = developers/start>Dev</a><a class="menu" href="https://help.example.org/en/docs/start">Docs</a>';
    const { check } = await checkDeveloperDocs("https://example.com", html);
    expect(check.data?.paths).toEqual(["/developers"]);
    expect(check.data?.linkedUrls).toEqual(["https://example.com/developers/start"]);
    expect(check.data?.fetchedUrls).toEqual([]);
    expect(check.data?.fetchesComplete).toBe(true);
  });

  it("reports published docs and developer subdomain links even when no guessed docs path resolves", async () => {
    mockAllProbesFail();
    const html = ["docs", "developer", "developers", "docs-other", "support"].map(name =>
      '<a href="https://' + name + '.example.org/#start">Link</a>').join("");
    const { check } = await checkDeveloperDocs("https://example.com", html);
    expect(check.status).toBe("fail");
    expect(check.data).toMatchObject({ paths: [], fetchedUrls: [], linksMeasured: true, fetchesComplete: true,
      linkedUrls: [], externalOrigins: ["https://docs.example.org", "https://developer.example.org", "https://developers.example.org"] });
    for (const [url] of vi.mocked(httpGet).mock.calls) {
      expect(new URL(url).origin).toBe("https://example.com");
    }
  });

  it.each([{ bodyIncomplete: true as const }, { status: 206 }, { headers: { "content-range": "bytes 0-5/100" } }])(
    "keeps positive observations and marks only the interrupted channel incomplete", async partial => {
      const html = '<a href="/docs">Docs</a>';
      const homepage = makeSuccess("https://example.com", html);
      const docs = makeSuccess("https://example.com/docs", "Documentation");
      mockProbePass("/docs", docs.body);
      const fromHome = await checkDeveloperDocs("https://example.com", html, 1000, { ...homepage, ...partial });
      expect(fromHome.check).toMatchObject({ status: "pass", data: {
        linkedUrls: [docs.url], fetchedUrls: [docs.url], linksMeasured: false, fetchesComplete: true } });
      vi.mocked(httpGet).mockImplementation(async url => url === docs.url ? { ...docs, ...partial } : makeFailure(url));
      const fromDocs = await checkDeveloperDocs("https://example.com", html, 1000, homepage);
      expect(fromDocs.check).toMatchObject({ status: "pass", data: {
        linkedUrls: [docs.url], fetchedUrls: [docs.url], linksMeasured: true, fetchesComplete: false } });
    },
  );

  it("stores bounded link samples with their totals and grades on every link", async () => {
    mockAllProbesFail();
    const long = "/docs/" + "a".repeat(3000);
    const html = '<a href="' + long + '">Long</a>' + Array.from({ length: 150 }, (_, i) => '<a href="/docs/p' + i + '">Guide</a>').join("") +
      Array.from({ length: 120 }, (_, i) => '<a href="https://docs.partner' + i + '.example/">Partner</a>').join("");
    const { check } = await checkDeveloperDocs("https://example.com", html);
    expect(check.status).toBe("pass");
    expect(check.data).toMatchObject({ linkedUrlsTotal: 151, linkedUrlsTruncated: true, externalOriginsTotal: 120, externalOriginsTruncated: true });
    expect(check.data?.linkedUrls).toEqual(Array.from({ length: 100 }, (_, i) => "https://example.com/docs/p" + i));
    expect(check.data?.externalOrigins).toHaveLength(100);
    expect(check.detail).toBe("Published documentation link (URL exceeds display limit) (returned a missing document)");
    expect(JSON.stringify(check).length).toBeLessThan(20_000);
    expect(discoveryGuidance(check).at(-1)).toBe("20 more published external docs origins not listed.");

    const { check: ordinary } = await checkDeveloperDocs("https://example.com", '<a href="/docs">Docs</a><a href="https://docs.other.example/">Other</a>');
    expect(ordinary.data).toMatchObject({ linkedUrls: ["https://example.com/docs"], linkedUrlsTotal: 1, externalOriginsTotal: 1 });
    expect(ordinary.data).not.toHaveProperty("linkedUrlsTruncated");
    expect(ordinary.data).not.toHaveProperty("externalOriginsTruncated");
  });

  it("shows a first link of exactly the display bound and hides a longer one", async () => {
    mockAllProbesFail();
    const fits = "https://example.com/docs/" + "a".repeat(2048 - 25);
    const { check } = await checkDeveloperDocs("https://example.com", '<a href="' + fits + '">Docs</a>');
    expect(check.detail).toBe("Published documentation link: " + fits + " (returned a missing document)");
    const { check: over } = await checkDeveloperDocs("https://example.com", '<a href="' + fits + 'a">Docs</a>');
    expect(over.detail).toBe("Published documentation link (URL exceeds display limit) (returned a missing document)");
  });

  it("names one omitted external docs origin in the singular", async () => {
    mockAllProbesFail();
    const html = Array.from({ length: 101 }, (_, i) => '<a href="https://docs.partner' + i + '.example/">Partner</a>').join("");
    const { check } = await checkDeveloperDocs("https://example.com", html);
    expect(discoveryGuidance(check).at(-1)).toBe("1 more published external docs origin not listed.");
  });

  it("keeps an unfetched over-long first link out of the detail", async () => {
    mockAllProbesFail();
    const html = '<a href="/docs/' + "a".repeat(3000) + '">Docs</a>';
    const homepage = { ...makeSuccess("https://example.com/", html), bodyIncomplete: true as const };
    const { check } = await checkDeveloperDocs("https://example.com", html, 1000, homepage);
    expect(check).toMatchObject({ status: "pass", detail: "Published documentation link (URL exceeds display limit)",
      data: { linksMeasured: false, linkedUrls: [], linkedUrlsTotal: 1, linkedUrlsTruncated: true } });
    expect(vi.mocked(httpGet).mock.calls).toHaveLength(5);
  });

  it("keeps linked routes and successful fetch destinations distinct after redirects", async () => {
    vi.mocked(httpGet).mockImplementation(async (url) => new URL(url).pathname === "/docs"
      ? makeSuccess("https://help.example.org/Docs/index/?token=secret#section")
      : makeFailure(url));
    const html = '<a href="docs/Guide?key=secret#start">Guide</a><a href="https://user:secret@example.org/en/docs">Legacy</a>';
    const { check } = await checkDeveloperDocs("https://example.com", html, 5000, "https://example.org/landing/");
    expect(check.data).toMatchObject({
      paths: ["/docs"],
      linkedUrls: ["https://example.org/landing/docs/Guide"],
      fetchedUrls: ["https://help.example.org/Docs/index/"],
      linksMeasured: true, fetchesComplete: false,
    });
    expect(JSON.stringify(check)).not.toContain("secret");
  });

  it("marks missing homepage evidence and interrupted fetches even when another probe succeeds", async () => {
    vi.mocked(httpGet).mockImplementation(async (url) => new URL(url).pathname === "/docs"
      ? makeSuccess(url)
      : { ok: false, error: { kind: "timeout", message: "Timed out", url } });
    const { check } = await checkDeveloperDocs("https://example.com", "", 5000, null);
    expect(check.status).toBe("pass");
    expect(check.data).toMatchObject({
      linkedUrls: [], fetchedUrls: ["https://example.com/docs"], linksMeasured: false, fetchesComplete: false,
    });
  });

  it("resolves relative anchors against the first HTML base href", async () => {
    mockAllProbesFail();
    const html = '<base target="_blank"><base href="../reference/"><a href="docs/Guide">Guide</a>';
    const result = await checkDeveloperDocs("https://example.com", html, 5000, "https://portal.example.org/en/start/");
    expect(result.check.data?.linkedUrls).toEqual(["https://portal.example.org/en/reference/docs/Guide"]);
  });

  it("ignores doc-like text outside anchor href path segments", async () => {
    mockAllProbesFail();
    const html = [
      '<a href="/docsarchive">Archive</a>',
      '<a data-href="/docs">Label</a>',
      `<a title="see href='/docs'" href="/help">Help</a>`,
      '<a href="/search?next=/docs">Search</a>',
      '<a href="https://docs-archive.example.com/">Home</a>',
    ].join("");
    const { check } = await checkDeveloperDocs("https://example.com", html);
    expect(check.status).toBe("fail");
  });

  it("returns fail when all 5 probes fail and no doc links in HTML", async () => {
    mockAllProbesFail();
    const { check } = await checkDeveloperDocs(
      "https://example.com",
      "<p>No docs</p>",
      5000,
    );
    expect(check.status).toBe("fail");
  });

  it("calls httpGet with maxBodyBytes 1_048_576 and no method:HEAD for all 5 probes", async () => {
    mockAllProbesFail();
    await checkDeveloperDocs("https://example.com", "", 5000);
    const calls = vi.mocked(httpGet).mock.calls;
    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call[1]).toEqual(expect.objectContaining({ maxBodyBytes: 1_048_576 }));
      // Should NOT pass method: "HEAD" -- uses default GET
      expect(call[1]).not.toHaveProperty("method");
    }
  });

  it("fires all 5 probes in parallel via Promise.all", async () => {
    // Verify all 5 URLs are probed
    mockAllProbesFail();
    await checkDeveloperDocs("https://example.com", "", 5000);
    const urls = vi.mocked(httpGet).mock.calls.map((c) => c[0]);
    expect(urls).toContain("https://example.com/docs");
    expect(urls).toContain("https://example.com/developers");
    expect(urls).toContain("https://example.com/developer");
    expect(urls).toContain("https://example.com/api/docs");
    expect(urls).toContain("https://example.com/documentation");
  });

  it("returns deduplicated paths from probes and link scanning", async () => {
    // /docs probe succeeds AND HTML has link to /docs
    mockProbePass("/docs");
    const html = '<a href="/docs/guide">Guide</a>';
    const { check } = await checkDeveloperDocs(
      "https://example.com",
      html,
      5000,
    );
    expect(check.status).toBe("pass");
    const paths = check.data?.paths as string[];
    // Should be deduplicated -- only one /docs entry
    expect(paths.filter((p) => p === "/docs")).toHaveLength(1);
  });

  it("passes timeout parameter through to httpGet", async () => {
    mockAllProbesFail();
    await checkDeveloperDocs("https://example.com", "", 3000);
    const calls = vi.mocked(httpGet).mock.calls;
    for (const call of calls) {
      expect(call[1]).toEqual(expect.objectContaining({ timeout: 3000 }));
    }
  });

  // --- Pages content tests ---

  it("returns pages with body content from successful probes", async () => {
    mockProbePass("/docs", guide);
    const { pages } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(pages).toHaveLength(1);
    expect(pages[0].content).toBe(guide);
    expect(pages[0].source).toBe("/docs");
  });

  it("returns empty pages when all probes fail", async () => {
    mockAllProbesFail();
    const { pages } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(pages).toHaveLength(0);
  });

  it("returns multiple pages from multiple successful probes", async () => {
    vi.mocked(httpGet).mockImplementation(async (url: string) => {
      const urlPath = new URL(url).pathname;
      if (urlPath === "/docs") return makeSuccess(url, guide);
      if (urlPath === "/developers") return makeSuccess(url, guide + "<p>Developers</p>");
      return makeFailure(url);
    });
    const { pages } = await checkDeveloperDocs("https://example.com", "", 5000);
    expect(pages).toHaveLength(2);
    expect(pages[0].source).toBe("/docs");
    expect(pages[0].content).toBe(guide);
    expect(pages[1].source).toBe("/developers");
    expect(pages[1].content).toBe(guide + "<p>Developers</p>");
  });
});

describe("checkDeveloperDocs under request-budget exhaustion", () => {
  const budgetDenied = {
    ok: false as const,
    error: { kind: "request_budget_exhausted" as const, message: "Scan request budget exhausted", url: "https://example.com/docs" },
  };

  it("reports error when all probes were denied and no doc links exist", async () => {
    vi.mocked(httpGet).mockResolvedValue(budgetDenied);
    const result = await checkDeveloperDocs("https://example.com", "<html><body>nothing here</body></html>");
    expect(result.check.status).toBe("error");
    expect(result.pages).toHaveLength(0);
  });

  it("still passes via homepage links when probes were denied", async () => {
    vi.mocked(httpGet).mockResolvedValue(budgetDenied);
    const result = await checkDeveloperDocs("https://example.com", '<a href="/docs">Docs</a>');
    expect(result.check.status).toBe("pass");
  });
});

describe("documentation identity and downstream attribution", () => {
  const origin = "https://example.com";
  const href = '<a href="/docs">Documentation</a>';
  const docs = origin + "/docs";
  const bait = '<a href="https://npmjs.com/package/phantom">SDK</a><h2>Webhook configuration</h2>';
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ["homepage-fallback", makeSuccess(origin + "/", bait)],
    ["login-interstitial", makeSuccess(origin + "/login", '<form><input type="password"><button>Sign in</button></form>' + bait)],
    ["incomplete", { ...makeSuccess(docs, guide + bait), status: 206 }],
    ["unverified", makeSuccess(docs, "<h1>Coming soon</h1>" + bait)],
    ["unverified", makeSuccess(docs, "<h1>API Reference</h1><p>Coming soon.</p>")],
    ["unverified", { ...makeSuccess(docs, "# API Reference"), headers: { "content-type": "text/markdown" } }],
    ["absent", makeFailure(docs)],
  ] as const)("keeps the published link but excludes %s from SDK, webhook and route evidence", async (state, response) => {
    const home = makeSuccess(origin + "/", href);
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? response : makeFailure(url));
    const result = await checkDeveloperDocs(origin, href, 100, home);
    expect(result.check.data).toMatchObject({ linkedUrls: [docs], verifiedUrls: [], observations: expect.arrayContaining([
      expect.objectContaining({ requestedUrl: docs, state }),
    ]) });
    expect(result.pages).toEqual([]);
    expect(checkSdkReferences(result.pages, { homepage: home, docs: result.routeSources }).data?.packageLinks).toEqual([]);
    expect(checkWebhookSupport(result.pages).status).toBe("fail");
    expect(linkedDocWasFetched(result.routeSources!, home)).toBe(false);
    const lines = discoveryGuidance(result.check).join(" ");
    if (state !== "absent") expect(lines).toContain(state);
    if (state === "homepage-fallback") expect(result.check.detail).toContain("returned the homepage");
    if (state === "absent") expect(result.check.detail).toContain("missing document");
    expect(httpGet).toHaveBeenCalledTimes(5);
  });

  it("deduplicates redirects to one verified page and retains the final source", async () => {
    const final = origin + "/reference/start";
    vi.mocked(httpGet).mockImplementation(async url => [docs, origin + "/developers"].includes(url)
      ? { ...makeSuccess(final, guide + bait), redirects: [url] } : makeFailure(url));
    const result = await checkDeveloperDocs(origin, href, 100, makeSuccess(origin + "/", href));
    expect(result.check.data?.verifiedUrls).toEqual([final]);
    expect(result.pages).toMatchObject([{ content: guide + bait, source: "/reference/start" }]);
    expect(checkWebhookSupport(result.pages).status).toBe("pass");
  });

  it.each(["/docs", "/start"])("labels a docs subdomain page at %s by its full URL", async path => {
    const sub = "https://docs.example.com" + path;
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? makeSuccess(url)
      : url === origin + "/developers" ? { ...makeSuccess(sub), redirects: [url] } : makeFailure(url));
    const result = await checkDeveloperDocs(origin, "", 100, makeSuccess(origin + "/", ""));
    expect(result.pages.map(page => page.source)).toEqual(["/docs", sub]);
    expect(result.check.data?.verifiedUrls).toEqual([docs, sub]);
  });

  it("labels the site's own docs page by its path after a docs subdomain page at the same path", async () => {
    const sub = "https://docs.example.com/developers";
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? { ...makeSuccess(sub), redirects: [url] }
      : url === origin + "/developers" ? makeSuccess(url) : makeFailure(url));
    const result = await checkDeveloperDocs(origin, "", 100, makeSuccess(origin + "/", ""));
    expect(result.pages.map(page => page.source)).toEqual([sub, "/developers"]);
    expect(result.check.data?.verifiedUrls).toEqual([sub, origin + "/developers"]);
  });

  it("identifies a docs origin serving a genuine guide at its own root and reuses its homepage", async () => {
    const docsOrigin = "https://docs.example.com";
    mockAllProbesFail();
    const result = await checkDeveloperDocs(docsOrigin, guide, 100, makeSuccess(docsOrigin + "/", guide));
    expect(result.check.data?.verifiedUrls).toEqual([docsOrigin + "/"]);
    expect(result.pages).toMatchObject([{ content: guide, source: "/" }]);
    expect(vi.mocked(httpGet).mock.calls).toHaveLength(5);
  });
});

describe("formats published alongside the first same-origin docs page", () => {
  const origin = "https://example.com";
  const docs = origin + "/docs/start/";
  const docsIndex = origin + "/manual/llms.txt";
  const alternate = docs + "guide.md";
  const home = '<a href="https://docs.other.example/">External</a><a href="/docs/start/">Guide</a><a href="/docs/second">Next</a>';
  const page = guide + '<a href="/manual/llms.txt">Index</a><link rel="alternate" type="text/markdown" href="guide.md">';
  const index = "# Developer guide\n\n## Integrations\n- [Getting started](topics/start.md)\n";
  const text = (url: string, body: string, type: string) => ({ ...makeSuccess(url, body), headers: { "content-type": type } });
  beforeEach(() => vi.clearAllMocks());

  it("resolves relative guide links against the index and keeps the supplementary reads direct", async () => {
    const responses = new Map([
      [docs, makeSuccess(docs, page)], [docsIndex, text(docsIndex, index, "text/plain")],
      [alternate, text(alternate, "# API quickstart\nInvoke GET /catalog.", "text/markdown; charset=utf-8")],
    ]);
    vi.mocked(httpGet).mockImplementation(async url => responses.get(url) ?? makeFailure(url));
    const { check } = await checkDeveloperDocs(origin, home, 500, makeSuccess(origin + "/", home));
    expect(check.data).toMatchObject({ verifiedUrls: [docs], externalOrigins: ["https://docs.other.example"],
      supplementary: { pageUrl: docs, index: { url: docsIndex, state: "verified", source: "published-link", links: [origin + "/manual/topics/start.md"] },
        markdown: { url: alternate, source: "published-alternate", state: "verified" } } });
    const calls = vi.mocked(httpGet).mock.calls;
    expect(calls[5]).toEqual([docs, { retry: false, maxRedirects: 5, redirectOrigins: [origin], maxBodyBytes: 1_048_576, timeout: 500 }]);
    expect(calls.slice(6)).toEqual([docsIndex, alternate].map(url => [url, {
      retry: false, maxRedirects: 0, maxBodyBytes: 1_048_576, timeout: 500,
    }]));
    expect(discoveryGuidance(check).join("\n")).toContain("milieu scan https://docs.other.example");
    expect(discoveryGuidance(check).join("\n")).toContain("Docs Markdown");
  });

  it("uses the linked guide at its redirected path as evidence for downstream checks", async () => {
    const start = origin + "/docs/start";
    const body = '<a href="/docs/start">Guide</a>';
    const page = guide + '<h2>Webhooks</h2><a href="https://www.npmjs.com/package/milieu-cli">SDK</a>';
    vi.mocked(httpGet).mockImplementation(async url => url === start
      ? { ...makeSuccess(docs, page), redirects: [start] } : makeFailure(url));
    const result = await checkDeveloperDocs(origin, body, 500, makeSuccess(origin + "/", body));
    expect(result.check.data).toMatchObject({ verifiedUrls: [docs], supplementary: { pageUrl: docs } });
    expect(checkSdkReferences(result.pages).status).toBe("pass");
    expect(checkWebhookSupport(result.pages, {}).status).toBe("pass");
  });

  it("verifies an index on all of its links and leaves an over-long link out of the stored list", async () => {
    const long = "/manual/" + "a".repeat(3000);
    const responses = new Map([[docs, makeSuccess(docs, page)],
      [docsIndex, text(docsIndex, "# Developer guide\n\n- [Long](" + long + ")\n- [Start](topics/start.md)\n", "text/plain")]]);
    vi.mocked(httpGet).mockImplementation(async url => responses.get(url) ?? makeFailure(url));
    const { check } = await checkDeveloperDocs(origin, home, 500, makeSuccess(origin + "/", home));
    expect(check.data?.supplementary).toMatchObject({ index: { state: "verified",
      links: [origin + "/manual/topics/start.md"], linksTruncated: true } });
    expect((check.data?.supplementary as { index: object }).index).not.toHaveProperty("linksTotal");
    responses.set(docsIndex, text(docsIndex, "# Developer guide\n\n- [Long](" + long + ")\n", "text/plain"));
    const { check: only } = await checkDeveloperDocs(origin, home, 500, makeSuccess(origin + "/", home));
    expect(only.data?.supplementary).toMatchObject({ index: { state: "verified", links: [], linksTruncated: true } });
  });

  it("stores the first 32 distinct index links and stops at a 33rd", async () => {
    const entries = (n: number) => Array.from({ length: n }, (_, i) => "- [Guide](topics/" + i + ".md)\n").join("");
    const stored = Array.from({ length: 32 }, (_, i) => origin + "/manual/topics/" + i + ".md");
    const responses = new Map([[docs, makeSuccess(docs, page)],
      [docsIndex, text(docsIndex, "# Developer guide\n\n" + entries(32) + "- [Again](topics/0.md)\n", "text/plain")]]);
    vi.mocked(httpGet).mockImplementation(async url => responses.get(url) ?? makeFailure(url));
    const { check: full } = await checkDeveloperDocs(origin, home, 500, makeSuccess(origin + "/", home));
    const index = (check: typeof full) => (check.data?.supplementary as { index: Record<string, unknown> }).index;
    expect(index(full).links).toEqual(stored);
    expect(index(full)).not.toHaveProperty("linksTruncated");
    expect(index(full)).not.toHaveProperty("linksTotal");
    responses.set(docsIndex, text(docsIndex, "# Developer guide\n\n" + entries(33) + "- [Again](topics/0.md)\n", "text/plain"));
    const { check: cut } = await checkDeveloperDocs(origin, home, 500, makeSuccess(origin + "/", home));
    expect(index(cut)).toEqual(expect.objectContaining({ state: "verified", links: stored, linksTruncated: true }));
    expect(index(cut)).not.toHaveProperty("linksTotal");
  });

  it("records a docs-path-only index as guessed and rejects a Markdown alternate that served HTML", async () => {
    const url = origin + "/docs";
    const guess = url + "/llms.txt";
    const alternate = origin + "/docs.md";
    const html = guide + '<link rel="alternate" type="text/markdown" href="/docs.md">';
    const responses = new Map([[url, makeSuccess(url, html)], [guess, text(guess, index, "text/plain")], [alternate, makeSuccess(alternate, guide)]]);
    vi.mocked(httpGet).mockImplementation(async address => responses.get(address) ?? makeFailure(address));
    const { check } = await checkDeveloperDocs(origin, '<a href="/docs">Docs</a>', 100);
    expect(check.data?.supplementary).toMatchObject({ index: { url: guess, source: "docs-path", state: "verified" },
      markdown: { url: alternate, state: "unverified" } });
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0]).filter(address => address === url)).toHaveLength(1);
  });

  it("reuses the cached root llms.txt including a failure and keeps an index HTML fallback unverified", async () => {
    const home = '<a href="/docs">Docs</a>';
    const doc = origin + "/docs";
    const root = origin + "/llms.txt";
    vi.mocked(httpGet).mockImplementation(async url => url === doc
      ? makeSuccess(doc, guide + '<a href="/llms.txt">Index</a>') : makeFailure(url));
    for (const [response, state] of [[makeFailure(root), "absent"],
      [text(root, "<!doctype html><h1>Fake</h1>", "text/plain"), "unverified"]] as const) {
      const { check } = await checkDeveloperDocs(origin, home, 100, makeSuccess(origin + "/", home), response);
      expect(check.data?.supplementary).toMatchObject({ index: { url: root, source: "published-link", state } });
    }
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0])).not.toContain(root);
  });

  it("records budget exhaustion as incomplete and reports Markdown only from its observed response", async () => {
    const doc = origin + "/docs";
    vi.mocked(httpGet).mockImplementation(async url => url === doc ? text(doc, "# API quickstart\nGET /catalog", "text/markdown") :
      url === doc + "/llms.txt" ? { ok: false, error: { kind: "request_budget_exhausted", url, message: "denied" } } : makeFailure(url));
    const { check } = await checkDeveloperDocs(origin, '<a href="/docs">Docs</a>', 100);
    expect(check.data?.supplementary).toMatchObject({ index: { state: "incomplete", errorKind: "request_budget_exhausted" },
      markdown: { url: doc, source: "docs-page", state: "verified" } });
    expect(vi.mocked(httpGet).mock.calls).toHaveLength(6);
  });

  it("restricts the single conventional request when the homepage links directly to that path", async () => {
    const url = origin + "/docs";
    vi.mocked(httpGet).mockImplementation(async (address, options) => {
      if (address !== url) return makeFailure(address);
      expect(options?.redirectOrigins).toEqual([origin]);
      return { ok: false, error: { kind: "http_error", statusCode: 302, message: "Redirect outside the allowed origins", url } };
    });
    const body = '<a href="/docs">Docs</a>';
    const home = makeSuccess(origin + "/", body);
    const { check, routeSources } = await checkDeveloperDocs(origin, body, 100, home);
    expect(check.data).toMatchObject({ verifiedUrls: [], fetchesComplete: false });
    expect(check.data).not.toHaveProperty("supplementary");
    expect(linkedDocWasFetched(routeSources!, home)).toBe(false);
    expect(vi.mocked(httpGet).mock.calls.filter(([address]) => address === url)).toHaveLength(1);
  });

  it("reads the link separately when a conventional fetch reached it through another site", async () => {
    const linked = origin + "/docs/start/";
    vi.mocked(httpGet).mockImplementation(async (url, options) => {
      if (url === origin + "/developers") {
        expect(options?.redirectOrigins).toBeUndefined();
        return { ...makeSuccess(linked), redirects: [url, "https://other.example/start"] };
      }
      if (url === linked) expect(options?.redirectOrigins).toEqual([origin]);
      return makeFailure(url);
    });
    const body = '<a href="/docs/start/">Guide</a>';
    const home = makeSuccess(origin + "/", body);
    const { check, routeSources } = await checkDeveloperDocs(origin, body, 100, home);
    expect(check.data?.verifiedUrls).toEqual([linked]); // independently verified by a conventional probe
    expect(check.data).not.toHaveProperty("supplementary");
    expect(linkedDocWasFetched(routeSources!, home)).toBe(false);
    expect(vi.mocked(httpGet).mock.calls.filter(([address]) => address === linked)).toHaveLength(1);
  });

  it("skips external, credential-bearing and query-bearing alternates without following them", async () => {
    const unsafe = ['https://other.example/doc.md', 'https://u:secret@example.com/doc.md', '/doc.md?token=secret']
      .map(href => '<link rel="alternate" type="text/markdown" href="' + href + '">').join("");
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? makeSuccess(docs, guide + unsafe) : makeFailure(url));
    const { check } = await checkDeveloperDocs(origin, home, 100);
    expect(check.data?.supplementary).not.toHaveProperty("markdown");
    expect(JSON.stringify(check)).not.toContain("secret");
    expect(vi.mocked(httpGet).mock.calls.every(([url]) => url.startsWith(origin + "/") && !url.includes("secret"))).toBe(true);
  });
});

it("keeps lookalike docs hosts as external references and ignores marketing copy at /docs", async () => {
  mockProbePass("/docs", '<h1>Documentation</h1><p>Get in touch for a guide.</p>');
  const html = '<a href="https://docs.example.com.other.test/">Partner</a>';
  const { check } = await checkDeveloperDocs("https://example.com", html);
  expect(check.status).toBe("fail");
  expect(check.data).toMatchObject({ linkedUrls: [], verifiedUrls: [], externalOrigins: ["https://docs.example.com.other.test"] });
});

describe("docs media types", () => {
  it.each(["Text/HTML; charset=UTF-8", "application/xhtml+xml"])("applies the parse guard to %s", type => {
    const guard = vi.spyOn(html, "inspectableHtml");
    try {
      const page = makeSuccess("https://example.com/docs");
      const markdown = { ...page, body: "# Types\nOption<T>", headers: { "content-type": "text/markdown" } };
      expect(inspectableDoc(markdown)).toBe(markdown);
      expect(guard).not.toHaveBeenCalled();
      const htmlPage = { ...page, headers: { "content-type": type } };
      expect(inspectableDoc(htmlPage)).toBe(htmlPage);
      expect(guard).toHaveBeenCalledWith(htmlPage);
    } finally {
      guard.mockRestore();
    }
  });
});

it("uses the XHTML docs page as published integration evidence", async () => {
  vi.mocked(httpGet).mockImplementation(async url => new URL(url).pathname === "/docs"
    ? { ...makeSuccess(url), headers: { "content-type": "application/xhtml+xml" } } : makeFailure(url));
  const { check } = await checkDeveloperDocs("https://example.com", "", 1000, makeSuccess("https://example.com", ""));
  expect(check).toMatchObject({ status: "pass", data: { verifiedUrls: ["https://example.com/docs"] } });
});

describe("homepage redirects within the same site", () => {
  const home = '<a href="/docs/start/">Guide</a>';
  const page = guide + '<a href="/docs/llms.txt">Index</a>';
  const index = "# Developer guide\n\n- [Getting started](start.md)\n";
  beforeEach(() => vi.clearAllMocks());

  it.each([["https://example.com", "https://www.example.com"], ["https://www.example.com", "https://example.com"],
    ["http://example.com", "https://example.com"]])("follows the linked docs page when %s lands on %s", async (base, landed) => {
    const docs = landed + "/docs/start/";
    const docsIndex = landed + "/docs/llms.txt";
    const responses = new Map([[docs, makeSuccess(docs, page)],
      [docsIndex, { ...makeSuccess(docsIndex, index), headers: { "content-type": "text/plain" } }]]);
    vi.mocked(httpGet).mockImplementation(async url => responses.get(url) ?? makeFailure(url));
    const homepage = { ...makeSuccess(landed + "/", home), redirects: [base + "/"] };
    const { check, pages, routeSources } = await checkDeveloperDocs(base, home, 100, homepage);
    expect(check.data).toMatchObject({ verifiedUrls: [docs], externalOrigins: [],
      supplementary: { pageUrl: docs, index: { url: docsIndex, source: "published-link", state: "verified" } } });
    expect(pages.map(item => item.source)).toEqual(["/docs/start/"]);
    expect(linkedDocWasFetched(routeSources!, homepage)).toBe(true);
  });

  it("reports the homepage links unmeasured when its inventory left links out, and still follows a docs link it kept", async () => {
    // 2,500 relative links that each resolve to 8,000 characters under the base; 16 MiB holds about 2,000.
    const crowd = `<base href="https://example.com/${"b".repeat(8000)}/">` + Array.from({ length: 2500 }, (_, i) => `<a href="p${i}">x</a>`).join("");
    vi.mocked(httpGet).mockImplementation(async url => makeFailure(url));
    const none = await checkDeveloperDocs("https://example.com", crowd, 100, makeSuccess("https://example.com/", crowd));
    expect(none.check).toMatchObject({ status: "error", detail: "Developer documentation could not be fully measured",
      data: { linksMeasured: false, linkedUrls: [], fetchesComplete: true } });
    expect(none.routeSources?.homeDocument).toMatchObject({ linksCut: true });

    const docs = "https://example.com/docs/start/";
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? makeSuccess(docs, guide) : makeFailure(url));
    const body = `<a href="${docs}">Docs</a>` + crowd;
    const linked = await checkDeveloperDocs("https://example.com", body, 100, makeSuccess("https://example.com/", body));
    expect(linked.check).toMatchObject({ status: "pass", data: { linksMeasured: false, linkedUrls: [docs], verifiedUrls: [docs] } });
  });

  it("runs format discovery when the linked docs path was probed at the scan origin and redirected", async () => {
    const docs = "https://www.example.com/docs";
    const docsIndex = docs + "/llms.txt";
    vi.mocked(httpGet).mockImplementation(async url => url === "https://example.com/docs"
      ? { ...makeSuccess(docs, guide + '<a href="/docs/llms.txt">Index</a>'), redirects: [url] }
      : url === docsIndex ? { ...makeSuccess(docsIndex, index), headers: { "content-type": "text/plain" } } : makeFailure(url));
    const homepage = { ...makeSuccess("https://www.example.com/", '<a href="/docs">Docs</a>'), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", homepage.body, 100, homepage);
    expect(check.data).toMatchObject({ verifiedUrls: [docs], externalOrigins: [],
      supplementary: { pageUrl: docs, index: { url: docsIndex, state: "verified" } } });
  });

  it("does not list the scan origin as an external docs origin after a same-site redirect", async () => {
    const docs = "https://www.example.com/docs/start/";
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? makeSuccess(docs, guide) : makeFailure(url));
    const body = home + '<a href="https://example.com/docs/abs/">Reference</a>';
    const homepage = { ...makeSuccess("https://www.example.com/", body), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", body, 100, homepage);
    expect(check.data).toMatchObject({ verifiedUrls: [docs], externalOrigins: [] });
    expect(discoveryGuidance(check).join("\n")).not.toContain("milieu scan https://example.com");
  });

  it("follows a docs link on the scan origin when the landed homepage links none of its own", async () => {
    const docs = "https://example.com/docs/guide/";
    const docsIndex = "https://example.com/docs/llms.txt";
    const responses = new Map([[docs, makeSuccess(docs, page)],
      [docsIndex, { ...makeSuccess(docsIndex, index), headers: { "content-type": "text/plain" } }]]);
    vi.mocked(httpGet).mockImplementation(async url => responses.get(url) ?? makeFailure(url));
    const body = `<a href="${docs}">Guide</a>`;
    const homepage = { ...makeSuccess("https://www.example.com/", body), redirects: ["https://example.com/"] };
    const { check, pages, routeSources } = await checkDeveloperDocs("https://example.com", body, 100, homepage);
    expect(check.data).toMatchObject({ verifiedUrls: [docs], externalOrigins: [],
      supplementary: { pageUrl: docs, index: { url: docsIndex, source: "published-link", state: "verified" } } });
    expect(pages.map(item => item.source)).toEqual(["/docs/guide/"]);
    expect(linkedDocWasFetched(routeSources!, homepage)).toBe(true);
  });

  it("prefers a docs link on the landed origin to an earlier one on the scan origin", async () => {
    const docs = "https://www.example.com/docs/start/";
    vi.mocked(httpGet).mockImplementation(async url => url === docs ? makeSuccess(docs, guide) : makeFailure(url));
    const body = '<a href="https://example.com/docs/abs/">Reference</a>' + home;
    const homepage = { ...makeSuccess("https://www.example.com/", body), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", body, 100, homepage);
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0])).not.toContain("https://example.com/docs/abs/");
    expect(check.data).toMatchObject({ verifiedUrls: [docs] });
  });

  it("labels a docs page served on the scan origin by its path", async () => {
    vi.mocked(httpGet).mockImplementation(async url => url === "https://example.com/docs" ? makeSuccess(url) : makeFailure(url));
    const homepage = { ...makeSuccess("https://www.example.com/", ""), redirects: ["https://example.com/"] };
    const { pages } = await checkDeveloperDocs("https://example.com", "", 100, homepage);
    expect(pages.map(item => item.source)).toEqual(["/docs"]);
  });

  it("lists both copies under distinct labels when each origin of the site serves a docs path", async () => {
    const landed = "https://www.example.com/docs";
    vi.mocked(httpGet).mockImplementation(async url => new URL(url).pathname === "/docs" ? makeSuccess(url) : makeFailure(url));
    const body = '<a href="/docs">Docs</a>';
    const homepage = { ...makeSuccess("https://www.example.com/", body), redirects: ["https://example.com/"] };
    const { check, pages } = await checkDeveloperDocs("https://example.com", body, 100, homepage);
    expect(pages.map(item => item.source)).toEqual(["/docs", landed]);
    expect(check.data).toMatchObject({ fetchedUrls: ["https://example.com/docs", landed],
      verifiedUrls: ["https://example.com/docs", landed], supplementary: { pageUrl: landed } });
  });

  it("keeps the landed origin's copy of a docs path that another documentation path redirected to", async () => {
    const landed = "https://www.example.com/docs";
    vi.mocked(httpGet).mockImplementation(async url => url === "https://example.com/docs" ? makeSuccess(url)
      : url === "https://example.com/developers" ? { ...makeSuccess(landed, guide + "<pre>npm install example-sdk</pre>"), redirects: [url] }
      : makeFailure(url));
    const body = '<a href="/docs">Docs</a>';
    const homepage = { ...makeSuccess("https://www.example.com/", body), redirects: ["https://example.com/"] };
    const { check, pages } = await checkDeveloperDocs("https://example.com", body, 100, homepage);
    expect(pages.map(item => item.source)).toEqual(["/docs", landed]);
    expect(check.data).toMatchObject({ verifiedUrls: ["https://example.com/docs", landed] });
    expect(checkSdkReferences(pages).status).toBe("pass");
  });

  it("lists the scan origin's copy after a landed homepage that is itself the docs page", async () => {
    const landed = "https://www.example.com/docs";
    vi.mocked(httpGet).mockImplementation(async url => url === "https://example.com/docs" ? makeSuccess(url) : makeFailure(url));
    const homepage = { ...makeSuccess(landed, guide + "<h2>Reference</h2>"), redirects: ["https://example.com/"] };
    const { check, pages } = await checkDeveloperDocs("https://example.com", homepage.body, 100, homepage);
    expect(pages.map(item => item.source)).toEqual(["/docs", "https://example.com/docs"]);
    expect(check.data).toMatchObject({ verifiedUrls: [landed, "https://example.com/docs"] });
  });

  it("keeps the scan origin for a homepage URL that was supplied rather than observed", async () => {
    mockAllProbesFail();
    const { check } = await checkDeveloperDocs("https://example.com", home, 100, "https://www.example.com/");
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0])).not.toContain("https://www.example.com/docs/start/");
    expect(check.data).toMatchObject({ linkedUrls: ["https://www.example.com/docs/start/"], externalOrigins: ["https://www.example.com"] });
    expect(check.data).not.toHaveProperty("supplementary");
  });

  it("reuses the root llms.txt for a docs page on the scan origin", async () => {
    const docs = "https://example.com/docs/guide/";
    vi.mocked(httpGet).mockImplementation(async url => url === docs
      ? makeSuccess(docs, guide + '<a href="/llms.txt">Index</a>') : makeFailure(url));
    const rootIndex = { ...makeSuccess("https://www.example.com/llms.txt", index), headers: { "content-type": "text/plain" },
      redirects: ["https://example.com/llms.txt"] };
    const body = `<a href="${docs}">Guide</a>`;
    const homepage = { ...makeSuccess("https://www.example.com/", body), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", body, 100, homepage, rootIndex);
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0])).not.toContain("https://example.com/llms.txt");
    expect(check.data).toMatchObject({ supplementary: { index: { url: "https://example.com/llms.txt", source: "published-link", state: "verified" } } });
  });

  it("reuses the redirected root llms.txt when the docs page links it", async () => {
    const docs = "https://www.example.com/docs/start/";
    const rootUrl = "https://www.example.com/llms.txt";
    vi.mocked(httpGet).mockImplementation(async url => url === docs
      ? makeSuccess(docs, guide + '<a href="/llms.txt">Index</a>')
      : url === rootUrl ? { ...makeSuccess(url, index), headers: { "content-type": "text/plain" } } : makeFailure(url));
    const rootIndex = { ...makeSuccess(rootUrl, index), headers: { "content-type": "text/plain" }, redirects: ["https://example.com/llms.txt"] };
    const homepage = { ...makeSuccess("https://www.example.com/", home), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", home, 100, homepage, rootIndex);
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0])).not.toContain(rootUrl);
    expect(check.data).toMatchObject({ supplementary: { index: { url: rootUrl, source: "published-link", state: "verified" } } });
  });

  it("does not credit a root llms.txt that redirected off the scan site", async () => {
    const docs = "https://www.example.com/docs/start/";
    const rootUrl = "https://www.example.com/llms.txt";
    vi.mocked(httpGet).mockImplementation(async url => url === docs
      ? makeSuccess(docs, guide + '<a href="/llms.txt">Index</a>') : makeFailure(url));
    const rootIndex = { ...makeSuccess(rootUrl, index), headers: { "content-type": "text/plain" },
      redirects: ["https://example.com/llms.txt", "https://example.org/llms.txt"] };
    const homepage = { ...makeSuccess("https://www.example.com/", home), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", home, 100, homepage, rootIndex);
    expect(check.data).toMatchObject({ supplementary: { index: { url: rootUrl, state: "incomplete" } } });
  });

  it("does not fetch a docs link from a homepage that landed on another site", async () => {
    mockAllProbesFail();
    const homepage = { ...makeSuccess("https://example.org/", home), redirects: ["https://example.com/"] };
    const { check } = await checkDeveloperDocs("https://example.com", home, 100, homepage);
    expect(vi.mocked(httpGet).mock.calls.map(call => call[0])).not.toContain("https://example.org/docs/start/");
    expect(check.data).toMatchObject({ verifiedUrls: [], linkedUrls: ["https://example.org/docs/start/"] });
    expect(check.data).not.toHaveProperty("supplementary");
  });
});
