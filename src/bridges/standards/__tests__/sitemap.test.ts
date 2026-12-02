import { gzipSync } from "node:zlib";
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpSuccess, HttpFailure } from "../../../core/types.js";

vi.mock("../../../utils/http-client.js", () => ({
  httpGetBytes: vi.fn(),
}));

import { checkSitemap } from "../sitemap.js";
import { httpGetBytes, type HttpBytesSuccess } from "../../../utils/http-client.js";

const mockHttpGet = vi.fn<(url: string, options?: { timeout?: number }) => Promise<HttpSuccess | HttpFailure>>();
const mockHttpGetBytes = vi.fn<(url: string) => Promise<HttpBytesSuccess | HttpFailure>>();

// --- Helpers ---

function makeSuccess(body: string, overrides: Partial<HttpSuccess> = {}): HttpSuccess {
  return {
    ok: true,
    url: "https://example.com/sitemap.xml",
    status: 200,
    headers: { "content-type": "application/xml" },
    body,
    redirects: [],
    durationMs: 50,
    ...overrides,
  };
}

function make404(): HttpFailure {
  return {
    ok: false,
    error: { kind: "http_error", message: "HTTP 404", statusCode: 404, url: "https://example.com/sitemap.xml" },
  };
}

function makeBytesSuccess(bytes: Uint8Array, overrides: Partial<HttpBytesSuccess> = {}): HttpBytesSuccess {
  return {
    ok: true,
    url: "https://example.com/sitemap.xml.gz",
    status: 200,
    headers: { "content-type": "application/gzip" },
    body: bytes,
    redirects: [],
    durationMs: 50,
    ...overrides,
  };
}

function makeSitemap(urls: string[]): string {
  const locs = urls.map((u) => `  <url><loc>${u}</loc></url>`).join("\n");
  return `<?xml version="1.0"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locs}\n</urlset>`;
}

function makeSitemapIndex(sitemapUrls: string[]): string {
  const locs = sitemapUrls.map((u) => `  <sitemap><loc>${u}</loc></sitemap>`).join("\n");
  return `<?xml version="1.0"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locs}\n</sitemapindex>`;
}

// --- Tests ---

describe("checkSitemap", () => {
  beforeEach(() => {
    mockHttpGet.mockReset();
    mockHttpGetBytes.mockReset();
    vi.mocked(httpGetBytes).mockImplementation(async (url, options) => {
      if (url.endsWith(".gz")) return mockHttpGetBytes(url);
      const result = await mockHttpGet(url, options);
      return result.ok ? { ...result, body: new TextEncoder().encode(result.body) } : result;
    });
  });

  describe("XML namespaces", () => {
    const SM = "http://www.sitemaps.org/schemas/sitemap/0.9";
    const urlsFor = async (xml: string) => {
      mockHttpGet.mockResolvedValue(make404());
      mockHttpGetBytes.mockResolvedValue(make404());
      mockHttpGet.mockResolvedValueOnce(makeSuccess(xml));
      return checkSitemap("https://example.com", []);
    };

    it("ignores image:loc in a Yoast-style image sitemap", async () => {
      const pages = Array.from({ length: 10 }, (_, i) =>
        `<url><loc>https://example.com/p${i}</loc><image:image><image:loc>https://cdn.example.net/i${i}.jpg</image:loc></image:image></url>`).join("");
      const xml = `<?xml version="1.0"?><urlset xmlns="${SM}" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${pages}</urlset>`;
      const result = await urlsFor(xml);
      expect(result.urls).toHaveLength(10);
      expect(result.check.detail).toContain("10 URLs");
      expect(result.check.data).toMatchObject({ ignoredCrossOrigin: 0 });
    });

    it("reads sm:-prefixed urlset and sitemapindex bound at the root", async () => {
      const set = await urlsFor(`<sm:urlset xmlns:sm="${SM}"><sm:url><sm:loc>https://example.com/a</sm:loc></sm:url></sm:urlset>`);
      expect(set.urls).toEqual(["https://example.com/a"]);
      const index = `<sm:sitemapindex xmlns:sm="${SM}"><sm:sitemap><sm:loc>https://example.com/c.xml</sm:loc></sm:sitemap></sm:sitemapindex>`;
      mockHttpGet.mockImplementation(async (url) => url.endsWith("/sitemap.xml") ? makeSuccess(index)
        : url.endsWith("/c.xml") ? makeSuccess(`<x:urlset xmlns:x="${SM}"><x:url><x:loc>https://example.com/child</x:loc></x:url></x:urlset>`) : make404());
      expect((await checkSitemap("https://example.com", [])).urls).toEqual(["https://example.com/child"]);
    });

    it("ignores a prefix other than the root's, even in a prefixed sitemap", async () => {
      const xml = `<urlset xmlns="${SM}" xmlns:x="urn:other"><url><loc>https://example.com/a</loc><x:loc>https://example.com/no</x:loc></url></urlset>`;
      expect((await urlsFor(xml)).urls).toEqual(["https://example.com/a"]);
      const other = `<sm:urlset xmlns:sm="${SM}" xmlns:image="urn:other"><sm:url><sm:loc>https://example.com/b</sm:loc><image:loc>https://example.com/no</image:loc></sm:url></sm:urlset>`;
      expect((await urlsFor(other)).urls).toEqual(["https://example.com/b"]);
    });

    it.each([
      ["https variant", "https://www.sitemaps.org/schemas/sitemap/0.9"],
      ["trailing slash", "http://www.sitemaps.org/schemas/sitemap/0.9/"],
      ["no www", "http://sitemaps.org/schemas/sitemap/0.9"],
      ["legacy Google", "http://www.google.com/schemas/sitemap/0.84"],
      ["empty", ""],
    ])("still reads unprefixed loc under a %s default namespace", async (_name, ns) => {
      const xml = `<urlset xmlns="${ns}"><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b</loc></url></urlset>`;
      expect((await urlsFor(xml)).urls).toEqual(["https://example.com/a", "https://example.com/b"]);
    });

    it("treats prefix case-insensitively when matching the root binding", async () => {
      const xml = `<sm:urlset xmlns:SM="${SM}" xmlns:image="urn:other"><sm:url><SM:loc>https://example.com/a</SM:loc><image:loc>https://example.com/no</image:loc></sm:url></sm:urlset>`;
      expect((await urlsFor(xml)).urls).toEqual(["https://example.com/a"]);
      const upper = `<SM:urlset xmlns:SM="${SM}"><SM:url><sm:loc>https://example.com/b</sm:loc></SM:url></SM:urlset>`;
      expect((await urlsFor(upper)).urls).toEqual(["https://example.com/b"]);
    });

    it("allows whitespace before > in loc tags", async () => {
      expect((await urlsFor(`<urlset xmlns="${SM}"><url><loc\n>https://example.com/a</loc ></url></urlset>`)).urls).toEqual(["https://example.com/a"]);
      expect((await urlsFor(`<sm:urlset xmlns:sm="${SM}"><sm:url><sm:loc >https://example.com/b</sm:loc\t></sm:url></sm:urlset>`)).urls).toEqual(["https://example.com/b"]);
    });

    it("still reads a sitemap with no namespace declarations", async () => {
      const xml = "<urlset><url><loc>https://example.com/a</loc></url><url><loc>https://example.com/b</loc></url></urlset>";
      expect((await urlsFor(xml)).urls).toEqual(["https://example.com/a", "https://example.com/b"]);
    });

  });
  it("returns Check with id 'sitemap' and label 'XML Sitemap'", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    const result = await checkSitemap("https://example.com", []);
    expect(result.check.id).toBe("sitemap");
    expect(result.check.label).toBe("XML Sitemap");
  });

  it("probes /sitemap.xml, /sitemap_index.xml, and /sitemap.xml.gz by default", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    await checkSitemap("https://example.com", []);
    // httpGet called for non-.gz paths, httpGetBytes for the .gz path
    expect(mockHttpGet).toHaveBeenCalledTimes(2);
    const urls = mockHttpGet.mock.calls.map((c) => c[0]);
    expect(urls).toContain("https://example.com/sitemap.xml");
    expect(urls).toContain("https://example.com/sitemap_index.xml");
    expect(mockHttpGetBytes).toHaveBeenCalledTimes(1);
    expect(mockHttpGetBytes.mock.calls[0][0]).toBe("https://example.com/sitemap.xml.gz");
  });

  it("also probes robots.txt sitemap URLs", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    await checkSitemap("https://example.com", [
      "https://example.com/custom-sitemap.xml",
    ]);
    // 3 non-.gz probes via httpGet + 1 .gz probe via fetch
    expect(mockHttpGet).toHaveBeenCalledTimes(3);
    const urls = mockHttpGet.mock.calls.map((c) => c[0]);
    expect(urls).toContain("https://example.com/custom-sitemap.xml");
  });

  it("caps the number of additional sitemap requests from robots.txt", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    await checkSitemap("https://example.com", Array.from({length: 10}, (_, i) => `https://example.com/map-${i}.xml`));
    expect(mockHttpGet).toHaveBeenCalledTimes(5);
  });

  it("rejects an HTML soft 404 at the sitemap path", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("<html><body>Page unavailable</body></html>"));
    mockHttpGetBytes.mockResolvedValue(make404());
    expect((await checkSitemap("https://example.com", [])).check.status).toBe("fail");
  });

  it("reads gzip content already decoded by the HTTP client", async () => {
    const sitemap = makeSitemap(["https://example.com/docs"]);
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(makeBytesSuccess(new TextEncoder().encode(sitemap), { headers: { "content-encoding": "gzip" } }));
    expect((await checkSitemap("https://example.com", [])).urls).toEqual(["https://example.com/docs"]);
  });

  it("deduplicates probe URLs", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    await checkSitemap("https://example.com", [
      "https://example.com/sitemap.xml", // same as default
    ]);
    expect(mockHttpGet).toHaveBeenCalledTimes(2); // not 3 — deduplicated
  });

  it("ignores cross-origin robots.txt sitemap URLs", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    await checkSitemap("https://example.com", [
      "https://other-site.com/sitemap.xml",
    ]);
    expect(mockHttpGet).toHaveBeenCalledTimes(2); // only default non-.gz paths
  });

  it("reads namespaced locations, character references and CDATA in gzip bytes at a plain XML URL", async () => {
    const xml = `<sm:urlset><sm:url><sm:loc><![CDATA[https://example.com/docs?x=1&y=2]]></sm:loc></sm:url>
      <!-- <sm:loc>https://example.com/ignored</sm:loc> --><sm:url><sm:loc>https://example.com/a&#x2f;b&amp;c</sm:loc></sm:url></sm:urlset>`;
    vi.mocked(httpGetBytes).mockImplementation(async url => url.endsWith("/map.xml") ? makeBytesSuccess(gzipSync(xml)) : make404());
    expect((await checkSitemap("https://example.com", ["/map.xml"])).urls).toEqual(["https://example.com/docs?x=1&y=2", "https://example.com/a/b&c"]);
  });

  it("returns pass with URL count for valid sitemap", async () => {
    const sitemap = makeSitemap([
      "https://example.com/page1",
      "https://example.com/page2",
      "https://example.com/page3",
    ]);
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(sitemap));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("pass");
    expect(result.urls).toHaveLength(3);
    expect(result.check.detail).toContain("3 URLs");
  });

  it("shows '+' in detail when URL extraction hits the cap", async () => {
    // Generate a sitemap with more than 1000 URLs
    const urls = Array.from({ length: 1001 }, (_, i) => `https://example.com/page${i}`);
    const sitemap = makeSitemap(urls);
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(sitemap));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("pass");
    expect(result.check.detail).toContain("1000+");
    expect(result.check.detail).toContain("URLs");
  });

  it("returns partial when sitemap exists but has no URLs", async () => {
    const emptySitemap = '<?xml version="1.0"?><urlset></urlset>';
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(emptySitemap));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("partial");
    expect(result.urls).toHaveLength(0);
  });

  it("returns fail when no sitemap found", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("fail");
    expect(result.urls).toHaveLength(0);
    expect(result.apiRelevantUrls).toHaveLength(0);
  });

  it("filters API-relevant URLs from sitemap", async () => {
    const sitemap = makeSitemap([
      "https://example.com/page1",
      "https://example.com/openapi.json",
      "https://example.com/api/v2/docs",
      "https://example.com/about",
      "https://example.com/graphql",
    ]);
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(sitemap));

    const result = await checkSitemap("https://example.com", []);
    expect(result.apiRelevantUrls).toContain("https://example.com/openapi.json");
    expect(result.apiRelevantUrls).toContain("https://example.com/api/v2/docs");
    expect(result.apiRelevantUrls).toContain("https://example.com/graphql");
    expect(result.apiRelevantUrls).not.toContain("https://example.com/page1");
    expect(result.check.detail).toContain("3 API-relevant");
  });

  it("follows sitemap index to child sitemaps", async () => {
    const index = makeSitemapIndex([
      "https://example.com/sitemap-pages.xml",
      "https://example.com/sitemap-api.xml",
    ]);
    const childSitemap = makeSitemap([
      "https://example.com/api/v1/users",
      "https://example.com/api/v1/orders",
    ]);

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(index));
    // Child sitemap fetches
    mockHttpGet.mockResolvedValueOnce(makeSuccess(childSitemap));
    mockHttpGet.mockResolvedValueOnce(makeSuccess(childSitemap));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("pass");
    // 2 child sitemaps * 2 URLs each = 4, but deduplicated = 2
    expect(result.urls).toHaveLength(2);
  });

  it("limits child sitemaps to 3", async () => {
    const index = makeSitemapIndex([
      "https://example.com/sitemap-1.xml",
      "https://example.com/sitemap-2.xml",
      "https://example.com/sitemap-3.xml",
      "https://example.com/sitemap-4.xml", // should be ignored
      "https://example.com/sitemap-5.xml", // should be ignored
    ]);

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(index));
    // Only 3 child fetches should happen
    mockHttpGet.mockResolvedValue(
      makeSuccess(makeSitemap(["https://example.com/page"])),
    );

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.data).toMatchObject({ childSitemapsTotal: 5, childSitemapsFetched: 3, truncated: true });
    // 2 initial non-.gz probes + 3 child fetches = 5 via httpGet
    // 1 .gz probe via fetch
    expect(mockHttpGet).toHaveBeenCalledTimes(5);
  });

  it("filters out cross-origin URLs from sitemap content", async () => {
    const sitemap = makeSitemap([
      "https://example.com/page1",
      "https://evil.com/page2",
    ]);
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(sitemap));

    const result = await checkSitemap("https://example.com", []);
    expect(result.urls).toEqual(["https://example.com/page1"]);
  });

  it("ignores non-XML responses", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess("Just plain text, not XML"));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("fail");
  });

  it("deduplicates URLs across multiple sitemaps", async () => {
    const sitemap1 = makeSitemap(["https://example.com/page1", "https://example.com/page2"]);
    const sitemap2 = makeSitemap(["https://example.com/page2", "https://example.com/page3"]);

    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(sitemap1));
    mockHttpGet.mockResolvedValueOnce(makeSuccess(sitemap2));

    const result = await checkSitemap("https://example.com", []);
    expect(result.urls).toHaveLength(3); // deduplicated
  });

  it("passes timeout to httpGet", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    await checkSitemap("https://example.com", [], 5000);

    for (const call of mockHttpGet.mock.calls) {
      expect(call[1]?.timeout).toBe(5000);
    }
  });

  // --- .gz support ---

  it("decompresses .gz sitemap probed at /sitemap.xml.gz", async () => {
    const sitemap = makeSitemap([
      "https://example.com/page1",
      "https://example.com/page2",
    ]);
    const gzipped = gzipSync(Buffer.from(sitemap, "utf-8"));

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(makeBytesSuccess(gzipped));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("pass");
    expect(result.urls).toHaveLength(2);
    expect(result.urls).toContain("https://example.com/page1");
  });

  it("follows .gz child sitemaps from a sitemap index", async () => {
    const index = makeSitemapIndex([
      "https://example.com/sitemap-0.xml.gz",
    ]);
    const childSitemap = makeSitemap([
      "https://example.com/api/v1/users",
      "https://example.com/docs",
    ]);
    const gzippedChild = gzipSync(Buffer.from(childSitemap, "utf-8"));

    // Initial probes: /sitemap.xml returns the index, others 404
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(index));
    // .gz probe returns 404
    mockHttpGetBytes.mockResolvedValueOnce(make404());
    // Child .gz fetch returns gzipped sitemap
    mockHttpGetBytes.mockResolvedValueOnce(makeBytesSuccess(gzippedChild));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("pass");
    expect(result.urls).toHaveLength(2);
    expect(result.urls).toContain("https://example.com/api/v1/users");
  });

  it("handles robots.txt referencing a .gz sitemap", async () => {
    const sitemap = makeSitemap([
      "https://example.com/page1",
    ]);
    const gzipped = gzipSync(Buffer.from(sitemap, "utf-8"));

    mockHttpGet.mockResolvedValue(make404());
    // .gz probes: first is the default /sitemap.xml.gz (404), second is the robots.txt one (success)
    mockHttpGetBytes.mockResolvedValueOnce(make404());
    mockHttpGetBytes.mockResolvedValueOnce(makeBytesSuccess(gzipped));

    const result = await checkSitemap("https://example.com", [
      "https://example.com/custom-sitemap.xml.gz",
    ]);
    expect(result.check.status).toBe("pass");
    expect(result.urls).toContain("https://example.com/page1");
  });

  it("accepts a .gz sitemap that decompresses to more than 1 MiB", async () => {
    // Real-world sitemaps routinely exceed 1 MiB decompressed; only the
    // 10 MiB decompression-bomb cap should reject a .gz body.
    const sitemap =
      makeSitemap(["https://example.com/page1", "https://example.com/page2"]) +
      "\n<!-- " + "x".repeat(2 * 1024 * 1024) + " -->";
    const gzipped = gzipSync(Buffer.from(sitemap, "utf-8"));

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(makeBytesSuccess(gzipped));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("pass");
    expect(result.urls).toContain("https://example.com/page1");
  });

  it("rejects a .gz sitemap that decompresses beyond 10 MiB without keeping it", async () => {
    // The bomb must be VALID sitemap XML: uncapped code would decompress it,
    // pass the XML sniff, and extract page1 — so this test discriminates
    // between capped and uncapped decompression.
    const bombXml =
      makeSitemap(["https://example.com/page1"]) +
      "\n<!-- " + "x".repeat(11 * 1024 * 1024) + " -->";
    const bomb = gzipSync(Buffer.from(bombXml, "utf-8"));

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(makeBytesSuccess(bomb));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("error");
    expect(result.urls).toHaveLength(0);
  });

  it("handles malformed gzip data safely", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(
      makeBytesSuccess(new Uint8Array([0x1f, 0x8b, 0xff, 0x00, 0x01, 0x02])),
    );

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("error");
  });

  it("fails safely when the compressed .gz body exceeds the download cap", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue({
      ok: false,
      error: { kind: "body_too_large", message: "Response body exceeds 1048576 bytes", url: "https://example.com/sitemap.xml.gz" },
    });

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("error");
  });

  // --- Improved diagnostic messages ---

  it("reports child fetch failures when sitemap index children fail", async () => {
    const index = makeSitemapIndex([
      "https://example.com/sitemap-0.xml",
    ]);

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(index));
    // Child sitemap fetch fails
    mockHttpGet.mockResolvedValueOnce(make404());

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("partial");
    expect(result.check.detail).toContain("child sitemap");
    expect(result.check.detail).toContain("failed to fetch");
  });

  it("reports when sitemap index references no children", async () => {
    const emptyIndex = '<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"></sitemapindex>';

    mockHttpGet.mockResolvedValue(make404());
    mockHttpGetBytes.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess(emptyIndex));

    const result = await checkSitemap("https://example.com", []);
    expect(result.check.status).toBe("partial");
    expect(result.check.detail).toContain("references no child sitemaps");
  });
});
