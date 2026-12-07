import { describe, expect, it } from "vitest";
import type { Check, HttpResponse, HttpSuccess } from "../../../core/types.js";
import { contractRoutes, HOME_LINKS_SIZE, htmlLinks, linkedDocWasFetched, readDocument, urlSample } from "../published-routes.js";

const origin = "https://example.com";
const endpoint = origin + "/definitions/v1";
const contract: Check = { id: "openapi_spec", label: "OpenAPI", status: "pass", data: { documentUrl: endpoint } };
const anchor = (href: string) => '<a href="' + href + '">link</a>';
const page = (url: string, body: string): HttpSuccess => ({
  ok: true, status: 200, url, redirects: [], headers: { "content-type": "text/html" },
  body: url === origin + "/" ? body : "<h1>API reference</h1><p>Use GET /v1/catalog to retrieve the sample.</p>" + body, durationMs: 1,
});

function observe(home: HttpSuccess, docs: HttpResponse[], check = contract, targets = [endpoint]) {
  const sources = { homeLinks: htmlLinks(home.body, home.url),
    docs: docs.map(response => ({ requestedUrl: origin + "/docs", response })) };
  return contractRoutes(check, targets, home, sources);
}

describe("published routes to a validated API description", () => {
  it("reports only observed entries and loses both links even when the spec and docs still resolve", () => {
    const docs = page(origin + "/docs", anchor(endpoint));
    const home = page(origin + "/", anchor("/docs") + anchor(endpoint + "#schemas"));
    const first = observe(home, [docs]);
    expect(first).toEqual({ complete: true, catalogVerified: false, capabilities: [{
      id: "openapi-description", label: "Discover the OpenAPI contract", routes: [
        { source: origin + "/", target: endpoint }, { source: origin + "/docs", target: endpoint },
      ],
    }] });
    expect(observe(page(home.url, anchor("/docs")), [docs]).capabilities[0].routes).toEqual([
      { source: docs.url, target: endpoint },
    ]);
    expect(observe(page(home.url, "OpenAPI and SDK available"), [docs])).toEqual({
      complete: true, catalogVerified: false, capabilities: [{ ...first.capabilities[0], routes: [] }],
    });
  });

  it("uses the response URL, first HTML base and entities, and ignores inert markup", () => {
    const doc = page(origin + "/v1/index", '<base href="https://example.com/definitions/">' +
      '<!-- <a href="/fake-comment"> --><script>\'<a href="/fake-script">\'</script>' +
      '<template><a href="/fake-template">x</a></template><a href="v&#49;">contract</a>');
    doc.redirects = [origin + "/docs"];
    const home = page(origin + "/", anchor("/docs"));
    expect(htmlLinks(doc.body, doc.url).map(url => url.href)).toEqual([endpoint]);
    const found = observe(home, [doc]);
    expect(found.capabilities[0].routes).toEqual([{ source: doc.url, target: endpoint }]);
    expect(linkedDocWasFetched({ homeLinks: htmlLinks(home.body, home.url),
      docs: [{ requestedUrl: origin + "/docs", response: doc }] }, home)).toBe(true);
  });

  it("excludes cached cross-origin conventional reads from published route evidence", () => {
    const home = page(origin + "/", anchor("/docs"));
    const doc = page(origin + "/reference", anchor(endpoint));
    doc.redirects = [origin + "/developers", "https://other.example/guide", origin + "/docs"];
    const docs = [{ requestedUrl: origin + "/developers", response: doc }];
    expect(linkedDocWasFetched({ homeLinks: htmlLinks(home.body, home.url), docs }, home)).toBe(false);
    expect(contractRoutes(contract, [endpoint], home, { homeLinks: htmlLinks(home.body, home.url), docs }))
      .toMatchObject({ capabilities: [{ routes: [] }], complete: false });
  });

  it("reads no link longer than a URL the scan uses", () => {
    const link = (length: number) => origin + "/docs/" + "a".repeat(length - origin.length - 6);
    // 8,192 characters is the longest reference the scan treats as a URL, whichever check reads it.
    expect(htmlLinks(anchor(link(8192)) + anchor(link(8193)), origin + "/").map(url => url.href)).toEqual([link(8192)]);
  });

  it("resolves no relative link under a base href too long to use", () => {
    const long = `<base href="https://example.com/${"p".repeat(8192)}/"><base href="/definitions/">`;
    // The page's relative links point under that base, not under the page URL or a later base.
    expect(htmlLinks(long + '<a href="v1">contract</a>', origin + "/docs").map(url => url.href)).toEqual([]);
    expect(htmlLinks(long + `<a href="v1">contract</a><a href="${endpoint}">contract</a>`, origin + "/docs").map(url => url.href)).toEqual([endpoint]);
  });

  it("resolves relative links under a base href that is too long only in its query or fragment", () => {
    const long = "x".repeat(9000);
    for (const tail of ["#" + long, "?session=" + long, "?v=1#" + long]) {
      expect(htmlLinks(`<base href="/definitions/${tail}"><a href="v1">contract</a>`, origin + "/docs").map(url => url.href)).toEqual([endpoint]);
    }
  });

  it("recognizes only verified redirect aliases and treats redacted selections as ambiguous", () => {
    const home = page(origin + "/", anchor("/spec-link") + anchor("/docs?token=private") + anchor(endpoint + "?token=private"));
    const result = observe(home, [page(origin + "/docs", anchor(endpoint))], contract, [endpoint, origin + "/spec-link"]);
    expect(result.complete).toBe(false);
    expect(result.capabilities[0].routes).toEqual([{ source: home.url, target: origin + "/spec-link" }]);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(observe(home, [], { ...contract, data: { documentUrl: endpoint, documentHasQuery: true } }).capabilities).toEqual([]);
  });

  it("marks uninspected docs and truncated or timed-out sources inconclusive; a confirmed 404 is measured", () => {
    const home = page(origin + "/", anchor("/docs"));
    const docs = page(origin + "/docs", anchor(endpoint));
    expect(observe(home, [{ ...docs, bodyIncomplete: true }]).complete).toBe(false);
    expect(observe({ ...home, bodyIncomplete: true }, [docs]).complete).toBe(false);
    expect(observe(page(home.url, anchor("/docs/unchecked")), [docs]).complete).toBe(false);
    const failure = { ok: false as const, error: { kind: "timeout" as const, message: "timeout", url: docs.url } };
    expect(observe(home, [failure]).complete).toBe(false);
    expect(observe(home, [{ ok: false, error: { kind: "http_error", message: "gone", url: docs.url, statusCode: 404 } }]).complete).toBe(true);
  });

  it("keeps a positively verified catalog alternative after home and docs links disappear", () => {
    const catalogRoute = { source: origin + "/.well-known/api-catalog", target: origin + "/published-spec" };
    const catalog = { ...contract, data: { ...contract.data, source: "api-catalog", catalogRoute } };
    const current = observe(page(origin + "/", ""), [], catalog, [endpoint, catalogRoute.target]);
    expect(current.catalogVerified).toBe(true);
    expect(current.capabilities[0].routes).toEqual([catalogRoute]);
    const unknown = observe(page(origin + "/", ""), []);
    expect(unknown.catalogVerified).toBe(false);
    expect(unknown.capabilities[0].routes).toEqual([]);
  });

  it("excludes asset links, home redirects, and partial representations from docs evidence", () => {
    const home = page(origin + "/", anchor("/") + anchor("/download"));
    const asset = page(origin + "/download", anchor(endpoint));
    const returnedHome = { ...home, redirects: [origin + "/docs"] };
    for (const doc of [asset, returnedHome]) {
      const sources = { homeLinks: htmlLinks(home.body, home.url),
        docs: [{ requestedUrl: origin + "/docs", response: doc }] };
      expect(linkedDocWasFetched(sources, home)).toBe(false);
      expect(observe(home, [doc]).capabilities[0].routes).toEqual([]);
    }
    const linked = page(home.url, anchor("/docs"));
    for (const partial of [{ ...asset, status: 206 }, { ...asset, headers: { ...asset.headers, "content-range": "bytes 0-4/100" } }]) {
      const sources = { homeLinks: htmlLinks(linked.body, linked.url),
        docs: [{ requestedUrl: origin + "/docs", response: partial }] };
      expect(linkedDocWasFetched(sources, linked)).toBe(false);
      expect(observe(linked, [partial]).complete).toBe(false);
    }
  });

  it("keeps an unverified advertised spec as a hint and recognizes query-free external entry pages", () => {
    const home = page(origin + "/", anchor(endpoint) + anchor("https://developers.example.org/"));
    const result = observe(home, [], { ...contract, status: "partial" });
    expect(result).toEqual({ complete: false, catalogVerified: false, capabilities: [] });
    expect(observe(home, []).complete).toBe(false);
  });

  it("leaves an over-long route out of the stored inventory and marks it incomplete", () => {
    const long = origin + "/spec/" + "a".repeat(2049 - origin.length - 6);
    const home = page(origin + "/", anchor(long) + anchor(endpoint));
    const result = observe(home, [], contract, [endpoint, long]);
    expect(result.complete).toBe(false);
    expect(result.capabilities[0].routes).toEqual([{ source: home.url, target: endpoint }]);
    const fits = long.slice(0, -1);
    const ordinary = observe(page(home.url, anchor(fits)), [], contract, [endpoint, fits]);
    expect(ordinary.complete).toBe(true);
    expect(ordinary.capabilities[0].routes).toEqual([{ source: home.url, target: fits }]);
    const catalogRoute = { source: origin + "/.well-known/api-catalog", target: long };
    const catalog = observe(page(home.url, ""), [], { ...contract, data: { ...contract.data, source: "api-catalog", catalogRoute } }, [endpoint, long]);
    expect(catalog).toMatchObject({ catalogVerified: true, complete: false, capabilities: [{ routes: [] }] });
  });

  it("leaves a route from an over-long source page out of the stored inventory and marks it incomplete", () => {
    const docsUrl = (length: number) => origin + "/docs/" + "a".repeat(length - origin.length - 6);
    const from = (length: number) => observe(page(origin + "/", anchor(docsUrl(length))), [page(docsUrl(length), anchor(endpoint))]);
    expect(docsUrl(2048)).toHaveLength(2048);
    expect(from(2048)).toMatchObject({ complete: true, capabilities: [{ routes: [{ source: docsUrl(2048), target: endpoint }] }] });
    expect(from(2049)).toMatchObject({ complete: false, capabilities: [{ routes: [] }] });
  });
});

describe("a document's link inventory", () => {
  // Under this base every relative link resolves to 8,025 characters, which with the 300 bytes of its URL is 8,325.
  const base = `<base href="${origin}/${"b".repeat(8000)}/">`;
  const relative = (count: number) => Array.from({ length: count }, (_, i) => anchor("p" + String(i).padStart(3, "0"))).join("");

  it("keeps the links that fit its size, in document order, and says when it left one out", () => {
    const cut = readDocument(base + relative(300), origin + "/docs");
    // 2 MiB holds 251 of them.
    expect(cut).toMatchObject({ linksCut: true, links: { length: 251 } });
    expect(cut.links.map(url => url.pathname.slice(-4))).toEqual(Array.from({ length: 251 }, (_, i) => "p" + String(i).padStart(3, "0")));
    expect(readDocument(base + relative(251), origin + "/docs")).toMatchObject({ linksCut: false, links: { length: 251 } });
  });

  it("gives the homepage eight times the room of a docs page", () => {
    expect(readDocument(base + relative(999), origin + "/", HOME_LINKS_SIZE)).toMatchObject({ linksCut: false, links: { length: 999 } });
  });

  it("counts a link once however often the page repeats it", () => {
    const repeated = Array.from({ length: 20_000 }, (_, i) => anchor("p00" + i % 5 + "#section-" + i)).join("");
    expect(readDocument(base + repeated, origin + "/docs")).toMatchObject({ linksCut: false, links: { length: 5 } });
  });

  it("marks the route inventory incomplete when the homepage or a docs page left links out", () => {
    const docs = page(origin + "/docs", anchor(endpoint));
    const home = page(origin + "/", anchor("/docs") + anchor(endpoint) + base + relative(2100));
    const homeDocument = readDocument(home.body, home.url, HOME_LINKS_SIZE);
    const fetched = [{ requestedUrl: origin + "/docs", response: docs }];
    // The routes among the links kept are still reported.
    expect(contractRoutes(contract, [endpoint], home, { homeLinks: homeDocument.links, homeDocument, docs: fetched })).toMatchObject({
      complete: false, capabilities: [{ routes: [{ source: origin + "/", target: endpoint }, { source: origin + "/docs", target: endpoint }] }] });
    const crowded = page(origin + "/docs", anchor(endpoint) + base + relative(300));
    expect(observe(page(origin + "/", anchor("/docs")), [crowded])).toMatchObject({
      complete: false, capabilities: [{ routes: [{ source: origin + "/docs", target: endpoint }] }] });
    expect(observe(page(origin + "/", anchor("/docs")), [docs]).complete).toBe(true);
  });
});

describe("bounded URL samples", () => {
  const url = (length: number, i = 0) => { const head = origin + "/p" + i + "-"; return head + "a".repeat(length - head.length); };

  it("keeps an entry of exactly the per-entry bound and counts a longer one", () => {
    expect(urlSample("links", [url(2048, 1), url(2049, 2)])).toEqual({ links: [url(2048, 1)], linksTotal: 2, linksTruncated: true });
    expect(urlSample("links", [url(2048, 1)])).toEqual({ links: [url(2048, 1)], linksTotal: 1 });
  });

  it("stores entries within a total character budget and counts those that do not fit", () => {
    const urls = Array.from({ length: 20 }, (_, i) => url(2000, i));
    const sample = urlSample("links", [...urls, url(768, 99)]);
    expect(sample).toEqual({ links: [...urls.slice(0, 16), url(768, 99)], linksTotal: 21, linksTruncated: true });
    expect(urlSample("links", [...urls.slice(0, 16), url(769, 99)])).toEqual({ links: urls.slice(0, 16), linksTotal: 17, linksTruncated: true });
    const short = Array.from({ length: 120 }, (_, i) => url(40, i));
    expect(urlSample("links", short)).toEqual({ links: short.slice(0, 100), linksTotal: 120, linksTruncated: true });
  });
});
