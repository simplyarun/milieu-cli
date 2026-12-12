import { gzipSync } from "node:zlib";
import { dump as dumpYaml } from "js-yaml";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ScanOutcome, ScanResult } from "../types.js";

// Real bridges, real HTTP client — only DNS and the network are stubbed.
// This exercises scan() end-to-end through all five bridges and the shared
// context, which the per-module unit tests never do.
vi.mock("../../utils/ssrf.js", () => ({
  validateDns: vi.fn(async () => ({ safe: true, addresses: ["93.184.216.34"] })),
  isPrivateIp: vi.fn(() => false),
}));

// The client calls undici's own fetch; route it back to the stubbed global
// fetch so networkStub() keeps intercepting the transport.
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: (input: unknown, init?: unknown) =>
      (globalThis.fetch as (i: unknown, n?: unknown) => Promise<Response>)(input, init),
  };
});

import { scan } from "../scan.js";
import { compareReports } from "../diff.js";

function assertOk(outcome: ScanOutcome): asserts outcome is ScanResult {
  expect(outcome.ok).toBe(true);
}

const OPENAPI_SPEC = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Test API", version: "1.0.0" },
  paths: {
    "/users": {
      get: {
        operationId: "listUsers",
        responses: { "200": { description: "A list of users" } },
      },
    },
  },
});

/** A fetch stub: 404 for everything except (optionally) a self-hosted spec. */
function networkStub(serveSpec: boolean, format: "json" | "yaml" = "json") {
  return vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (serveSpec && url.endsWith(`/openapi.${format}`)) {
      return new Response(format === "yaml" ? dumpYaml(JSON.parse(OPENAPI_SPEC)) : OPENAPI_SPEC, {
        status: 200,
        headers: { "content-type": `application/${format}` },
      });
    }
    return new Response("", { status: 404 });
  });
}

describe("scan() scoring is monotone and reproducible", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps caller-owned options outside the worker", async () => {
    vi.stubGlobal("fetch", networkStub(false));
    const options = { maxRequests: 1, auxiliary: () => true };
    assertOk(await scan("https://example.com", options));
  });

  it("has explanations for every check returned by a complete scan", async () => {
    vi.stubGlobal("fetch", networkStub(true));
    const report = await scan("https://example.com");
    assertOk(report);
    for (const bridge of report.bridges) {
      expect(bridge.checks.length, bridge.name).toBeGreaterThan(0);
      for (const check of bridge.checks) expect(check.why, check.id).toBeTruthy();
    }
  });

  it("compares serialized scans when a release removes guidance from the same 401", async () => {
    const origin = "https://example.com";
    const spec = {
      openapi: "3.1.0", info: { title: "Projects", version: "1" },
      paths: { "/projects": { get: { operationId: "listProjects", security: [{ bearer: [] }] } } },
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
    };
    let includeChallenge = true;
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === origin + "/openapi.json") return Response.json(spec);
      if (url === origin + "/projects") {
        const headers = new Headers({ "content-type": "application/json" });
        if (includeChallenge) headers.set("www-authenticate", "Bearer");
        return new Response('{"error":"unauthorized"}', { status: 401, headers });
      }
      if (url === origin || url === origin + "/") return new Response("Public homepage");
      return new Response("", { status: 404 });
    });
    const base = await scan(origin, { silent: true });
    includeChallenge = false;
    const head = await scan(origin, { silent: true });
    assertOk(base);
    assertOk(head);
    const auth = (report: ScanResult) => report.bridges[4].checks.find(c => c.id === "context_auth_legibility");
    expect(auth(base)?.status).toBe("partial");
    expect(auth(head)?.status).toBe("partial");
    const diff = compareReports(JSON.parse(JSON.stringify(base)), JSON.parse(JSON.stringify(head)));
    expect(diff.findings).toMatchObject([{ bridgeId: 5, kind: "regression", target: "GET /projects" }]);
  });

  it("publishing an OpenAPI spec never lowers the overall score", async () => {
    vi.stubGlobal("fetch", networkStub(false));
    const noSpec = await scan("https://example.com", { silent: true });
    assertOk(noSpec);

    vi.stubGlobal("fetch", networkStub(true));
    const withSpec = await scan("https://example.com", { silent: true });
    assertOk(withSpec);

    if (noSpec.overallScore === null) throw new Error("Expected a scored baseline");
    // The whole point of monotone scoring: adding a signal can only help.
    expect(withSpec.overallScore).toBeGreaterThanOrEqual(noSpec.overallScore);
    // And in this case it strictly helps — the spec is discoverable.
    expect(withSpec.overallScore).toBeGreaterThan(noSpec.overallScore);
  });

  it("distinguishes an SDK inventory change from losing the last published route to a still-reachable contract", async () => {
    const origin = "https://release.example.com";
    let sdk = '<a href="https://www.npmjs.com/package/@example/projects">Projects package</a>';
    const commonSdk = '<a href="https://www.npmjs.com/package/@example/client">Client package</a>';
    let link = '<a href="/openapi.json">OpenAPI contract</a>';
    let docsStatus = 200;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(input);
      const html = (body: string, status = 200) =>
        new Response("<html><body>" + body + "</body></html>", { status, headers: { "content-type": "text/html" } });
      if (url.origin === origin) {
        if (url.pathname === "/") return html('<a href="/docs">Developer docs</a>');
        if (url.pathname === "/docs") return html("<h1>API quickstart</h1><p>Install the client to list projects.</p>" + link + sdk + commonSdk, docsStatus);
        if (url.pathname === "/openapi.json") return new Response(OPENAPI_SPEC, { headers: { "content-type": "application/json" } });
      }
      return new Response("", { status: 404 });
    });
    const capture = async () => {
      const outcome = await scan(origin, { silent: true });
      assertOk(outcome);
      return JSON.parse(JSON.stringify(outcome)) as ScanResult;
    };
    const base = await capture();
    sdk = "";
    const withoutSdk = await capture();
    link = "";
    const withoutLink = await capture();
    docsStatus = 403;
    const unreadableDocs = await capture();

    expect(base.bridges[1].checks.find(c => c.id === "openapi_spec")?.data?.documentUrl).toBe(origin + "/openapi.json");
    expect(base.bridges[3].score).toBeGreaterThan(0);
    for (const release of [withoutSdk, withoutLink]) {
      expect(release.bridges.map(b => b.score)).toEqual(base.bridges.map(b => b.score));
      expect(release.overallScore).toBe(base.overallScore);
      expect(release.bridges[3].checks).toEqual(base.bridges[3].checks);
    }
    for (const release of [base, withoutSdk]) {
      expect(release.bridges[2].checks.find(c => c.id === "sdk_references")?.status).toBe("pass");
    }
    expect(compareReports(base, withoutSdk).findings).toMatchObject([{
      bridgeId: 3, checkId: "sdk_references", kind: "inventory", target: "https://www.npmjs.com/package/@example/projects" }]);
    expect(compareReports(withoutSdk, withoutLink).findings).toMatchObject([{
      bridgeId: 3, checkId: "api_presence", capabilityId: "openapi-description", kind: "regression",
      before: expect.stringContaining("/docs → /openapi.json"), after: expect.stringContaining("No route observed"),
    }]);
    expect(compareReports(withoutSdk, unreadableDocs).findings.filter(f => f.capabilityId))
      .toMatchObject([{ kind: "inconclusive", after: expect.stringContaining("coverage incomplete") }]);
  }, 30_000);

  it("Bridge 4 scores 0 (not null) with no spec, and > 0 once a spec is found", async () => {
    vi.stubGlobal("fetch", networkStub(false));
    const noSpec = await scan("https://example.com", { silent: true });
    assertOk(noSpec);
    expect(noSpec.bridges[3].id).toBe(4);
    expect(noSpec.bridges[3].score).toBe(0);

    vi.stubGlobal("fetch", networkStub(true));
    const withSpec = await scan("https://example.com", { silent: true });
    assertOk(withSpec);
    expect(withSpec.bridges[3].score).toBeGreaterThan(0);
  });

  it("scores equivalent JSON and YAML contracts identically throughout the scan", async () => {
    vi.stubGlobal("fetch", networkStub(true, "json"));
    const json = await scan("https://example.com", { silent: true });
    assertOk(json);
    vi.stubGlobal("fetch", networkStub(true, "yaml"));
    const yaml = await scan("https://example.com", { silent: true });
    assertOk(yaml);

    expect(yaml.bridges[1].checks.find(c => c.id === "openapi_spec")?.status).toBe("pass");
    expect(yaml.bridges[3].score).toBeGreaterThan(0);
    expect(yaml.bridges[3].checks).toEqual(json.bridges[3].checks);
    expect(yaml.bridges[4].checks).toEqual(json.bridges[4].checks);
    expect(yaml.bridges.map(b => b.score)).toEqual(json.bridges.map(b => b.score));
    expect(yaml.overallScore).toBe(json.overallScore);
  });

  it("produces the same score for the same surface state (reproducible)", async () => {
    vi.stubGlobal("fetch", networkStub(false));
    const first = await scan("https://example.com", { silent: true });
    assertOk(first);

    vi.stubGlobal("fetch", networkStub(false));
    const second = await scan("https://example.com", { silent: true });
    assertOk(second);

    expect(second.overallScore).toBe(first.overallScore);
    expect(second.bridges.map((b) => b.score)).toEqual(
      first.bridges.map((b) => b.score),
    );
  });

  it("only Bridge 3 is unscored when discovery completes and finds no spec", async () => {
    vi.stubGlobal("fetch", networkStub(false));
    const result = await scan("https://example.com", { silent: true });
    assertOk(result);

    const nullScored = result.bridges.filter((b) => b.score === null).map((b) => b.id);
    expect(nullScored).toEqual([3]);
  });

  it("averages three scored bridges when the contract is protected, retaining independent Context evidence", async () => {
    const origin = "https://example.com";
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === origin + "/openapi.json") return new Response("", { status: 401 });
      if (url === origin + "/api") return Response.json({ version: "1" }, { headers: { "x-api-version": "1" } });
      return new Response("", { status: 404 });
    });
    const result = await scan(origin, { silent: true });
    assertOk(result);
    const [reach, standards, separation, schema, context] = result.bridges;
    expect(schema).toMatchObject({ score: null, scoreLabel: null, status: "not_evaluated" });
    expect(separation.score).toBeNull();
    expect(context.checks.find(c => c.id === "context_auth_clarity")).toMatchObject({ status: "error" });
    expect(context.checks.find(c => c.id === "context_versioning_signal")).toMatchObject({ status: "pass" });
    expect(result.overallScore).toBe(Math.round((reach.score! + standards.score! + context.score!) / 3));
  });

  it("treats a spec too large to inspect as unknown downstream, not as missing", async () => {
    const values = Array(20_000).fill("1").join(", ");
    const body = `openapi: 3.1.0\npaths: {}\nx-values: &values [${values}]\nx-copy: [*values, *values, *values, *values]`;
    vi.stubGlobal("fetch", async (url: string) => url.endsWith("/openapi.yaml")
      ? new Response(body, { headers: { "content-type": "application/yaml" } }) : new Response("", { status: 404 }));
    const result = await scan("https://example.com", { silent: true });
    assertOk(result);
    const [reach, standards, separation, schema, context] = result.bridges;
    expect(standards.checks.find(c => c.id === "openapi_spec")).toMatchObject({ status: "error", data: { measured: false } });
    expect(schema).toMatchObject({ score: null, status: "not_evaluated" });
    expect(separation.message).toContain("OpenAPI discovery incomplete");
    expect(context.checks.find(c => c.id === "context_auth_clarity")).toMatchObject({ status: "error" });
    expect(result.overallScore).toBe(Math.round((reach.score! + standards.score! + context.score!) / 3));
  });

  it("treats a JSON spec nested past the depth bound like the YAML one, keeping Standards evaluated", async () => {
    let deep: unknown = { type: "string" };
    for (let i = 0; i < 130; i++) deep = { type: "object", properties: { a: deep } };
    const body = JSON.stringify({ openapi: "3.0.0", info: { title: "t", version: "1" }, paths: {}, components: { schemas: { Deep: deep } } });
    vi.stubGlobal("fetch", async (url: string) => url.endsWith("/openapi.json")
      ? new Response(body, { headers: { "content-type": "application/json" } }) : new Response("", { status: 404 }));
    const result = await scan("https://example.com", { silent: true });
    assertOk(result);
    const [reach, standards, separation, schema, context] = result.bridges;
    expect(standards.status).toBe("evaluated");
    expect(standards.checks.find(c => c.id === "openapi_spec")).toMatchObject({ status: "error", data: { measured: false } });
    expect(schema).toMatchObject({ score: null, status: "not_evaluated" });
    expect(separation.message).toContain("OpenAPI discovery incomplete");
    expect(result.overallScore).toBe(Math.round((reach.score! + standards.score! + context.score!) / 3));
  });

  it("keeps Standards evaluated when a sitemap lists a thousand long API URLs", async () => {
    const urls = Array.from({ length: 1000 }, (_, i) => `https://example.com/api/v1/${i}/${"a".repeat(1200)}`);
    const sitemap = gzipSync(`<?xml version="1.0"?><urlset>${urls.map(u => `<url><loc>${u}</loc></url>`).join("")}</urlset>`);
    vi.stubGlobal("fetch", async (url: string) => url.endsWith("/sitemap.xml.gz")
      ? new Response(sitemap, { headers: { "content-type": "application/gzip" } }) : new Response("", { status: 404 }));
    const result = await scan("https://example.com", { silent: true });
    assertOk(result);
    expect(result.bridges.map(b => b.status)).toEqual(Array(5).fill("evaluated"));
    const check = result.bridges[1].checks.find(c => c.id === "sitemap");
    expect(check).toMatchObject({ status: "pass", data: { totalUrls: 1000, apiRelevantUrlsTotal: 1000, apiRelevantUrlsTruncated: true } });
    expect(check?.data?.apiRelevantUrls).toEqual(urls.slice(0, 20));
  });

  it("analyses a catch-all site whose every path returns the same page just under the response cap", async () => {
    // One character above U+00FF makes V8 store the whole page at two bytes per character.
    const page = new TextEncoder().encode("<!doctype html><html><body><p>’" + "x".repeat(4.9 * 1024 * 1024) + "</p></body></html>");
    vi.stubGlobal("fetch", async () => new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } }));
    const result = await scan("https://shop.example", { silent: true, registryLookup: false });
    assertOk(result);
    expect(result.bridges[1]).toMatchObject({ status: "evaluated" });
    expect(result.bridges[1].checks.find(c => c.id === "openapi_spec")).toMatchObject({ status: "fail", data: { measured: true } });
    for (const bridge of result.bridges.slice(2)) expect(bridge.message ?? "").not.toContain("Standards evidence unavailable");
  }, 60_000);

  it("analyses a catch-all site whose every path returns the same dense JSON page just under the response cap", async () => {
    // Parsing this page once holds over 20 times its size; it names no spec, introspection, agent card or MCP key.
    const page = new TextEncoder().encode('{"a":"’","x":[' + "{},".repeat(Math.floor(4.9 * 1024 * 1024 / 3)) + "{}]}");
    vi.stubGlobal("fetch", async () => new Response(page, { headers: { "content-type": "application/json" } }));
    const result = await scan("https://shop.example", { silent: true, registryLookup: false });
    assertOk(result);
    expect(result.bridges[1]).toMatchObject({ status: "evaluated" });
    const checks = result.bridges[1].checks;
    expect(checks.find(c => c.id === "openapi_spec")).toMatchObject({ status: "fail", data: { measured: true } });
    expect(checks.find(c => c.id === "graphql_endpoint")).toMatchObject({ status: "fail", data: { measured: true } });
    expect(checks.find(c => c.id === "standards_a2a_agent_card")).toMatchObject({ status: "fail", data: { measured: true } });
    expect(checks.find(c => c.id === "mcp_endpoint")).toMatchObject({ status: "fail", data: { probeState: "unrecognized" } });
    for (const bridge of result.bridges.slice(2)) expect(bridge.message ?? "").not.toContain("Standards evidence unavailable");
  }, 60_000);

  it("grades a redirected API catalog as a measured OpenAPI miss", async () => {
    vi.stubGlobal("fetch", async (url: string) => url.endsWith("/.well-known/api-catalog")
      ? new Response("", { status: 302, headers: { location: "https://example.com/catalog" } }) : new Response("", { status: 404 }));
    const result = await scan("https://example.com", { silent: true });
    assertOk(result);
    expect(result.bridges[1].checks.find(c => c.id === "openapi_spec")).toMatchObject({ status: "fail", data: { measured: true } });
  });

  it("reports an unmeasured schema after the discovery budget runs out and preserves API explanations", async () => {
    vi.stubGlobal("fetch", networkStub(false));
    const report = await scan("https://example.com", { silent: true, maxRequests: 1 });
    assertOk(report);
    expect(report.incomplete).toBe(true);
    expect(report.bridges[3]).toMatchObject({ status: "not_evaluated", score: null, scoreLabel: null, checks: [] });
    expect(report.bridges[4].checks.find(check => check.id === "context_auth_clarity")?.status).toBe("error");
    expect(report.bridges[1].checks.find(check => check.id === "openapi_spec")?.why).toBeTruthy();
  });

  it("keeps Separation evaluated when a docs portal homepage links thousands of docs, API and package pages", async () => {
    const segment = "x".repeat(70);
    const links = (prefix: string) => Array.from({ length: 12_000 }, (_, i) => `<a href="${prefix}${i}/${segment}">l</a>`).join("");
    const home = "<html><body><h1>Home</h1>" + links("/docs/guides/p") + links("/api/reference/op") +
      links("https://www.npmjs.com/package/p") + "</body></html>";
    vi.stubGlobal("fetch", async (input: string | URL) => new URL(input).pathname === "/"
      ? new Response(home, { headers: { "content-type": "text/html" } }) : new Response("", { status: 404 }));
    const report = await scan("https://example.com", { silent: true });
    assertOk(report);
    const separation = report.bridges[2];
    expect(separation.status).toBe("evaluated");
    const data = (id: string) => separation.checks.find(check => check.id === id)?.data;
    expect(data("developer_docs")).toMatchObject({ linkedUrlsTotal: 12_000, linkedUrlsTruncated: true });
    expect(data("api_presence")).toMatchObject({ apiLinksTotal: 12_000, apiLinksTruncated: true });
    expect(data("sdk_references")).toMatchObject({ packageLinksTotal: 12_000, packageLinksTruncated: true, packageLinksComplete: false });
    expect(separation.checks.map(check => check.status)).toEqual(["pass", "pass", "pass", "fail"]);
  }, 60_000);

  it("keeps Separation evaluated with every stored list full and every docs and contract URL at the URL bound", async () => {
    const origin = "https://example.com";
    // A same-origin path whose URL is exactly the 8192 characters a link or redirect target may have.
    const bound = (prefix: string, suffix = "") => prefix + "a".repeat(8192 - origin.length - prefix.length - suffix.length) + suffix;
    const pad = (prefix: string, i: number) => prefix + i + "-" + "x".repeat(2048 - (prefix + i + "-").length);
    const list = (make: (i: number) => string) => Array.from({ length: 101 }, (_, i) => `<a href="${make(i)}">l</a>`).join("");
    const docPaths = ["/docs", "/developers", "/developer", "/api/docs", "/documentation"];
    const spec = ["/openapi.json", ...[1, 2, 3, 4, 5].map(i => bound(`/s${i}/`, "/openapi.json"))];
    const [home, first, index, alternate] = [bound("/docs/home/"), bound("/docs/first/"), bound("/i/", "/llms.txt"), bound("/m/")];
    const page = (extra = "") => `<html><head><title>API Documentation</title><link rel="alternate" type="text/markdown" href="${alternate}">` +
      "</head><body><h1>API Documentation</h1><p>Call the REST API endpoints with curl. npm install site-sdk.</p><h2>Webhooks</h2>" +
      `<a href="${index}">llms</a>` + spec.map(path => `<a href="${path}">spec</a>`).join("") + extra + "</body></html>";
    const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
    const redirect = (location: string) => () => new Response("", { status: 302, headers: { location } });
    const routes: Record<string, () => Response> = {
      "/": redirect(home),
      [home]: () => html(page(`<a href="${first}">first</a>` + docPaths.map(path => `<a href="${path}">d</a>`).join("") +
        list(i => pad(origin + "/docs/g", i)) + list(i => pad("/api/r", i)) + list(i => pad("https://www.npmjs.com/package/p", i)) +
        list(i => `https://docs.h${i}.${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.com/`))),
      [first]: () => html(page()),
      [index]: () => new Response("# Site\n\n## Docs\n\n" + Array.from({ length: 40 }, (_, i) => `- [x](${pad(origin + "/p", i).slice(origin.length)})`).join("\n"),
        { headers: { "content-type": "text/plain" } }),
      [alternate]: () => new Response("# Docs\n", { headers: { "content-type": "text/markdown" } }),
      [spec[5]]: () => new Response(OPENAPI_SPEC, { headers: { "content-type": "application/json" } }),
    };
    docPaths.forEach((path, i) => { routes[path] = redirect(bound(`/r${i}/`)); routes[bound(`/r${i}/`)] = () => html(page()); });
    spec.slice(0, 5).forEach((path, i) => { routes[path] = redirect(spec[i + 1]); });
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(input);
      return (url.origin === origin ? routes[url.pathname] : undefined)?.() ?? new Response("", { status: 404 });
    });
    const report = await scan(origin, { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges.map(b => b.status)).toEqual(Array(5).fill("evaluated"));
    expect(report.bridges[1].checks.find(check => check.id === "openapi_spec")?.status).toBe("pass");
    const separation = report.bridges[2];
    const data = (id: string) => separation.checks.find(check => check.id === id)?.data;
    expect(data("developer_docs")).toMatchObject({ linkedUrlsTruncated: true, externalOriginsTruncated: true,
      supplementary: { pageUrl: origin + first, index: { url: origin + index, linksTruncated: true } } });
    expect((data("developer_docs")?.supplementary as { index: { links: string[] } }).index.links).toHaveLength(32);
    expect((data("developer_docs")?.verifiedUrls as string[]).length).toBe(7);
    expect((data("api_presence")?.routeEvidence as { complete: boolean }).complete).toBe(false);
    expect(separation.checks.map(check => check.status)).toEqual(["pass", "pass", "pass", "pass"]);
  }, 60_000);

  it("keeps Separation evaluated and leaves a 300,000-character docs link out of the report", async () => {
    const link = "/docs/" + "a".repeat(300_000);
    vi.stubGlobal("fetch", async (input: string | URL) => new URL(input).pathname === "/"
      ? new Response(`<html><body><a href="${link}">Docs</a></body></html>`, { headers: { "content-type": "text/html" } })
      : new Response("", { status: 404 }));
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges[2].status).toBe("evaluated");
    expect(JSON.stringify(report.bridges[2])).not.toContain("a".repeat(2049));
  }, 60_000);

  it("does not measure a missing sitemap when the robots.txt Sitemap list was cut before a declared one", async () => {
    // Each relative line resolves to a URL as long as the one robots.txt was served from: 200 outgrow the retained list.
    const directory = "/" + "r".repeat(8000) + "/";
    // Two short lines after the cut would fill the probes robots.txt gets, if the retained list could skip an entry.
    const robots = "User-agent: *\nAllow: /\n" + "Sitemap: missing.xml\n".repeat(200) + "Sitemap: declared.xml\n" +
      "Sitemap: https://example.com/a.xml\nSitemap: https://example.com/b.xml\n";
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const { pathname } = new URL(input);
      if (pathname === "/robots.txt") return new Response(null, { status: 301, headers: { location: directory + "robots.txt" } });
      if (pathname === directory + "robots.txt") return new Response(robots, { headers: { "content-type": "text/plain" } });
      if (pathname === directory + "declared.xml") return new Response('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        "<url><loc>https://example.com/docs</loc></url></urlset>", { headers: { "content-type": "application/xml" } });
      return new Response("", { status: 404 });
    });
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges[0].checks.find(c => c.id === "robots_txt")).toMatchObject({ status: "pass", data: { sitemapsTotal: 203 } });
    expect(report.bridges[1].checks.find(c => c.id === "sitemap")).toMatchObject({ status: "error",
      detail: "Sitemap discovery incomplete", data: { measured: false } });
  }, 60_000);

  it("measures a missing sitemap when every Sitemap line past the retained ones repeats one of them", async () => {
    const directory = "/" + "r".repeat(8000) + "/";
    const robots = "User-agent: *\nAllow: /\n" + "Sitemap: missing.xml\n".repeat(200);
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const { pathname } = new URL(input);
      if (pathname === "/robots.txt") return new Response(null, { status: 301, headers: { location: directory + "robots.txt" } });
      if (pathname === directory + "robots.txt") return new Response(robots, { headers: { "content-type": "text/plain" } });
      return new Response("", { status: 404 });
    });
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges[0].checks.find(c => c.id === "robots_txt")).toMatchObject({ status: "pass", data: { sitemapsTotal: 200 } });
    // The one sitemap robots.txt names was probed, so its absence is measured.
    expect(report.bridges[1].checks.find(c => c.id === "sitemap")).toMatchObject({ status: "fail",
      detail: "No XML sitemap found", data: { measured: true } });
  }, 60_000);

  it.each([["cut at the read limit", false], ["declared larger than the read limit", true]] as const)(
    "does not measure a missing sitemap when robots.txt was %s", async (_, declared) => {
    // The Sitemap line lies past the 500 KiB that are read of robots.txt.
    const robots = "User-agent: *\nAllow: /\n" + "# filler\n".repeat(60_000) + "Sitemap: https://example.com/declared.xml\n";
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const { pathname } = new URL(input);
      if (pathname === "/robots.txt") return new Response(robots, { headers: { "content-type": "text/plain",
        ...(declared && { "content-length": String(robots.length) }) } });
      if (pathname === "/declared.xml") return new Response('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' +
        "<url><loc>https://example.com/docs</loc></url></urlset>", { headers: { "content-type": "application/xml" } });
      return new Response("", { status: 404 });
    });
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges[0].checks.find(c => c.id === "robots_txt")).toMatchObject({ status: "error",
      detail: declared ? "Response body exceeds 512000 bytes" : "Only part of robots.txt at example.com was available" });
    expect(report.bridges[1].checks.find(c => c.id === "sitemap")).toMatchObject({ status: "error",
      detail: "Sitemap discovery incomplete", data: { measured: false } });
  }, 60_000);

  it("keeps Separation and Context evaluated when the homepage base href is a multi-megabyte data: URL", async () => {
    // Resolving a link against such a base reads the whole base, and this page has 110,000 distinct links.
    let links = "";
    for (let i = 0; i < 110_000; i++) links += `<a href=x${i}>l</a>`;
    const home = `<html><head><base href="data:text/plain,${"a".repeat(2_400_000)}"></head><body>${links}` +
      '<a href="https://example.com/terms">Terms</a></body></html>';
    vi.stubGlobal("fetch", async (input: string | URL) => new URL(input).pathname === "/"
      ? new Response(home, { headers: { "content-type": "text/html" } })
      : new Response("", { status: 404 }));
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges[2].status).toBe("evaluated");
    expect(report.bridges[4].status).toBe("evaluated");
    expect(report.bridges[4].checks.find(c => c.id === "context_tos_url")).toMatchObject({ status: "partial",
      data: { source: "page", url: "https://example.com/terms" } });
    // Long enough for both bridges to run out their time limit, so a regression fails here and not after the stub is gone.
  }, 150_000);

  it("keeps Context evaluated when a page resolves thousands of links against a base as long as a URL may be", async () => {
    // Each relative link resolves to a URL as long as its base. Kept together, 20,000 of them outgrow the bridge's heap.
    let links = "";
    for (let i = 0; i < 20_000; i++) links += `<a href="item-${i}">Item ${i}</a>`;
    const home = `<html><head><base href="https://example.com/${"b".repeat(8000)}/"></head><body>${links}` +
      '<a href="terms">Terms of Service</a></body></html>';
    vi.stubGlobal("fetch", async (input: string | URL) => new URL(input).pathname === "/"
      ? new Response(home, { headers: { "content-type": "text/html" } })
      : new Response("", { status: 404 }));
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    assertOk(report);
    expect(report.bridges[4].status).toBe("evaluated");
    // The Terms link is the last one on the page.
    expect(report.bridges[4].checks.find(c => c.id === "context_tos_url")).toMatchObject({ status: "partial",
      data: { source: "page", url: null, urlOmitted: true } });
  }, 60_000);
});
