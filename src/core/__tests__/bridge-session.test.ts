/**
 * Real scan() with real bridge workers. The parent thread performs every probe,
 * so stubbing fetch and DNS here reaches the requests made for each bridge.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// A scaled-down bridge time limit. Bridge sessions derive the probe deadline from the same constant.
const limits = vi.hoisted(() => ({ bridgeMs: 60_000 }));
vi.mock("../../utils/analysis-worker.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../utils/analysis-worker.js")>(),
  get ANALYSIS_TIME_LIMIT_MS() { return limits.bridgeMs; },
}));

vi.mock("../../utils/ssrf.js", () => ({
  validateDns: vi.fn(async () => ({ safe: true, addresses: ["93.184.216.34"] })),
}));

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: (input: unknown, init?: unknown) =>
      (globalThis.fetch as (i: unknown, n?: unknown) => Promise<Response>)(input, init),
  };
});

import { formatScanOutput } from "../../render/format-scan.js";
import { scan } from "../scan.js";
import { createBridgeRunner, probeReply } from "../bridge-session.js";
import { runWithScanRequestContext } from "../../utils/http-client.js";
import type { BridgeId, ScanOptions, ScanOutcome, ScanResult } from "../types.js";

const ORIGIN = "https://example.com";
const HOME = "<!doctype html><html><head><title>Home</title></head><body><h1>Home</h1><a href=\"/docs\">Docs</a></body></html>";

function assertOk(outcome: ScanOutcome): asserts outcome is ScanResult {
  expect(outcome.ok).toBe(true);
}

/** Serve a small site and record every URL the parent fetched. A "*" route answers every path no other route does. */
function serve(routes: Record<string, () => Response | Promise<Response>>): string[] {
  const fetched: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    fetched.push(url.href);
    const route = routes[url.pathname];
    if (route) return route();
    if (url.pathname === "/") return new Response(HOME, { status: 200, headers: { "content-type": "text/html" } });
    if (routes["*"]) return routes["*"]();
    return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
  }));
  return fetched;
}

/** One bridge on its own, as scan() runs it but with no evidence from earlier bridges. */
function runBridge<Id extends BridgeId>(id: Id, baseUrl: string, options: ScanOptions) {
  return runWithScanRequestContext(options, () =>
    createBridgeRunner({ url: baseUrl, domain: "example.com", baseUrl, options, shared: {} })(id));
}

/** A request that hangs until the client gives up on it. */
const stall = (init?: { signal?: AbortSignal }) => new Promise<Response>((_, reject) => {
  const signal = init?.signal;
  if (signal?.aborted) reject(signal.reason);
  signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
});

const robots = (extra: string) => () =>
  new Response("User-agent: *\nAllow: /\n" + extra, { status: 200, headers: { "content-type": "text/plain" } });

describe("probe replies", () => {
  const url = "https://example.com/llms.txt";
  const cancelled = { ok: false as const, error: { kind: "cancelled" as const, message: "Request cancelled", url } };

  it("answers a probe the bridge deadline cut off as a timeout at the same URL", () => {
    expect(probeReply(cancelled, true)).toEqual({ ok: false, error: { kind: "timeout", message: "Bridge time limit reached", url } });
  });

  it("leaves a cancellation before the deadline as the caller's own", () => {
    expect(probeReply(cancelled, false)).toBe(cancelled);
  });

  it("keeps an answer that arrived after the deadline", () => {
    // Rewritten as a timeout, a measured miss would read as unmeasured.
    const missing = { ok: false as const, error: { kind: "http_error" as const, statusCode: 404, message: "HTTP 404", url } };
    const page = { ok: true as const, status: 200, url, redirects: [], headers: {}, body: "# Example", durationMs: 1 };
    expect(probeReply(missing, true)).toBe(missing);
    expect(probeReply(page, true)).toBe(page);
  });
});

describe("bridge probes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    limits.bridgeMs = 60_000;
  });

  it("uses full discovery URLs but keeps private URL components out of reports", async () => {
    const sitemap = ORIGIN + "/map.xml?signature=private-map";
    const fetched = serve({
      "/": () => new Response("", { status: 302, headers: { location: "/landing?ticket=private-redirect" } }),
      "/landing": () => new Response('<html><body><a href="https://private-user:private-pass@example.com/terms?ref=private-terms">Terms</a></body></html>',
        { headers: { "content-type": "text/html", "x-robots-tag": "other /tag?key=private-header" } }),
      "/robots.txt": robots(`Disallow: /hidden?key=private-rule\nSitemap: ${sitemap}\n`),
      "/map.xml": () => new Response(`<urlset><url><loc>${ORIGIN}/api/v2/items?key=private-item</loc></url></urlset>`),
      "/llms.txt": () => new Response("# Read /docs#private-section\n"),
      "/.well-known/security.txt": () => new Response("Contact: mailto:security@example.com?subject=private-subject\nExpires: 2099-01-01T00:00:00Z\n"),
    });
    const result = await scan("EXAMPLE.com/private-input?token=private-query#private-fragment", { registryLookup: false });
    assertOk(result);
    expect(fetched).toContain(sitemap);
    expect(fetched).toContain(ORIGIN + "/landing?ticket=private-redirect");
    expect(fetched.join(" ")).not.toContain("private-input");
    expect(result).toMatchObject({ url: ORIGIN, scannedOrigin: ORIGIN });
    const checks = result.bridges.flatMap(bridge => bridge.checks);
    const data = (id: string) => checks.find(c => c.id === id)?.data;
    expect(data("http_status")).toMatchObject({ finalUrl: ORIGIN + "/landing" });
    expect(data("robots_txt")).toMatchObject({ sitemaps: [ORIGIN + "/map.xml"] });
    expect(data("sitemap")).toMatchObject({ apiRelevantUrls: [ORIGIN + "/api/v2/items"] });
    expect(data("context_tos_url")).toMatchObject({ url: ORIGIN + "/terms" });
    expect(data("context_contact_info")).toMatchObject({ email: "security@example.com" });
    expect(data("llms_txt")).toMatchObject({ firstLine: "# Read /docs" });
    expect(JSON.stringify(result)).not.toMatch(/private-|[?](signature|key|ticket)=/);
    const verbose = formatScanOutput(result, true, true);
    expect(verbose).not.toContain("private-");
    expect(verbose).toContain("disallow /hidden [path clipped]");
  }, 30_000);

  it("scans a site that names a URL too long to request as it scans the site without it", async () => {
    const fetched = serve({ "/robots.txt": robots(`Sitemap: ${ORIGIN}/${"s".repeat(40_000)}\n`) });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 2000 });
    assertOk(result);

    expect(result.bridges.map(b => b.status)).toEqual(["evaluated", "evaluated", "evaluated", "evaluated", "evaluated"]);
    expect(fetched.some(url => url.length > 2048)).toBe(false);
    expect(result.incomplete).toBe(false);

    const ordinary = serve({ "/robots.txt": robots("") });
    const baseline = await scan(ORIGIN, { registryLookup: false, timeout: 2000 });
    assertOk(baseline);
    const grades = (report: ScanResult) => report.bridges.map(b => [b.score, ...b.checks.map(c => c.id + "=" + c.status)]);
    expect(grades(result)).toEqual(grades(baseline));
    expect(result.requestContext?.started).toBe(baseline.requestContext?.started);
    expect(fetched.length).toBe(ordinary.length);
  }, 30_000);

  it("leaves a probe unmeasured when it redirects to a URL too long to request", async () => {
    const target = `${ORIGIN}/specs/${"s".repeat(8200)}.json`;
    const fetched = serve({ "/openapi.json": () => new Response("", { status: 301, headers: { location: target } }) });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 2000 });
    assertOk(result);

    expect(fetched).not.toContain(target);
    expect(result.bridges[1].checks.find(c => c.id === "openapi_spec")).toMatchObject({ status: "error", data: { measured: false } });
    // The spec may be at the target, so Schema declines instead of scoring a missing spec.
    expect(result.bridges[3]).toMatchObject({ status: "not_evaluated", message: expect.stringMatching(/OpenAPI discovery was incomplete/) });
  }, 30_000);

  it("grades a homepage that redirects to a URL too long to request as one that did not answer", async () => {
    const target = `${ORIGIN}/${"h".repeat(8200)}`;
    const fetched = serve({ "/": () => new Response("", { status: 301, headers: { location: target } }) });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 2000 });
    assertOk(result);

    expect(fetched).not.toContain(target);
    const reachability = result.bridges[0];
    // Graded as a redirect chain past the hop limit is: the site was asked and did not serve a homepage.
    expect(reachability.checks.find(c => c.id === "http_status")).toMatchObject({ status: "fail",
      detail: expect.stringContaining("Redirect URL too long (max 8192)") });
    // No page was read, so what its markup or headers say about robots is not measured.
    expect(reachability.checks.find(c => c.id === "meta_robots")?.status).toBe("error");
    expect(reachability.checks.find(c => c.id === "x_robots_tag")?.status).toBe("error");
  }, 30_000);

  it("keeps what a bridge measured when its probes stall past the bridge time limit", async () => {
    limits.bridgeMs = 6000;
    // Every path but the homepage hangs until the client gives up on it.
    vi.stubGlobal("fetch", vi.fn((input: unknown, init?: { signal?: AbortSignal }) => new URL(String(input)).pathname === "/"
      ? Promise.resolve(new Response(HOME, { status: 200, headers: { "content-type": "text/html" } })) : stall(init)));
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 1000 });
    assertOk(result);

    // Schema declines on its own when OpenAPI discovery is incomplete; it is not skipped for missing evidence.
    expect(result.bridges.map(b => b.status)).toEqual(["evaluated", "evaluated", "evaluated", "not_evaluated", "evaluated"]);
    expect(result.bridges[3].message).toMatch(/OpenAPI discovery was incomplete/);
    const standards = result.bridges[1];
    expect(standards.score).not.toBeNull();
    expect(standards.checks.find(c => c.id === "sitemap")?.status).toBe("error");
    expect(standards.durationMs).toBeLessThan(limits.bridgeMs);
  }, 60_000);

  it("leaves Reachability unevaluated when its own probes outlast the bridge time limit", async () => {
    limits.bridgeMs = 6000;
    // HEAD hangs and GET answers. Ending the HEAD retry early would report a homepage that was never requested as timed out.
    const fetched: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: unknown, init?: { method?: string; signal?: AbortSignal }) => {
      fetched.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return init?.method === "HEAD" ? stall(init)
        : Promise.resolve(new Response(HOME, { status: 200, headers: { "content-type": "text/html" } }));
    }));
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 3000 });
    assertOk(result);

    expect(fetched).toEqual(["HEAD /", "HEAD /"]);
    expect(result.bridges[0]).toMatchObject({ status: "not_evaluated", message: "Analysis time limit exceeded", checks: [] });
    expect(result.bridges[0].abort).toBeUndefined();
  }, 30_000);

  it("reports a probe ended by the bridge time limit as a timeout, not as a cancellation", async () => {
    limits.bridgeMs = 6000;
    // Nothing answers, and one attempt may run far longer than the bridge.
    let ended = 0;
    vi.stubGlobal("fetch", vi.fn((_input: unknown, init?: { signal?: AbortSignal }) =>
      stall(init).finally(() => { ended ||= performance.now(); })));
    const started = performance.now();
    const standards = await runBridge(2, ORIGIN, { registryLookup: false, timeout: 20_000 });

    expect(standards.status).toBe("evaluated");
    expect(standards.checks.find(c => c.id === "llms_txt")).toMatchObject({ status: "error", data: { errorKind: "timeout" } });
    // Probes end at five sixths of the limit, which leaves the bridge the last sixth to report.
    expect(ended).toBeGreaterThan(0);
    expect(ended - started).toBeGreaterThanOrEqual(4950);
    expect(ended - started).toBeLessThan(limits.bridgeMs);
  }, 30_000);

  it("sets the probe deadline at five sixths of the bridge time limit and releases it when the bridge ends", async () => {
    serve({});
    const set = vi.spyOn(globalThis, "setTimeout");
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      await runBridge(2, ORIGIN, { registryLookup: false, timeout: 2000 });
      const deadlines = set.mock.calls.flatMap(([, ms], call) => ms === limits.bridgeMs * 5 / 6 ? [set.mock.results[call].value] : []);
      expect(deadlines).toHaveLength(1);
      // Left running, it would hold a caller's process open for most of a minute after the scan.
      expect(clear).toHaveBeenCalledWith(deadlines[0]);

      set.mockClear();
      await runBridge(1, ORIGIN, { registryLookup: false, timeout: 2000 });
      expect(set.mock.calls.filter(([, ms]) => ms === limits.bridgeMs * 5 / 6)).toEqual([]);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  }, 30_000);

  it("fails only the request when a bridge asks for a URL too large to post", async () => {
    // No scan input or site reference is this long any more, so the bridge runs on a context built by hand.
    const fetched = serve({});
    const reachability = await runBridge(1, `${ORIGIN}/${"a".repeat(40_000)}`, { registryLookup: false, timeout: 2000 });

    expect(reachability.status).toBe("evaluated");
    expect(reachability.checks.find(c => c.id === "https_available")?.status).toBe("pass");
    expect(reachability.checks.find(c => c.id === "http_status")).toMatchObject({ status: "fail", detail: "Probe exceeds the analysis output limit" });
    expect(reachability.abort).toBeUndefined();
    expect(fetched).toEqual([ORIGIN + "/"]);
  }, 30_000);

  it("carries shared evidence that serializes under the snapshot limit to later bridges", async () => {
    const page = "<!doctype html><html><head><title>Docs</title></head><body>" +
      "<p>Agents read this documentation paragraph about the product.</p>\n".repeat(70_000) + "</body></html>";
    const llms = "# Example\n\n> Summary\n\n## Docs\n\n" + "- [Endpoint](https://example.com/docs/x): a documented page\n".repeat(78_000);
    const spec = JSON.stringify({ openapi: "3.0.0", info: { title: "API", version: "1" }, paths: { "/items": { get: {
      operationId: "list", parameters: [{ name: "kind", in: "query", schema: { type: "integer", enum: Array.from({ length: 1_500_000 }, (_, i) => i % 10) } }],
      responses: { 200: { description: "ok" } } } } } });
    serve({
      "/": () => new Response(page, { status: 200, headers: { "content-type": "text/html" } }),
      "/llms.txt": () => new Response(llms, { status: 200, headers: { "content-type": "text/plain" } }),
      "/openapi.json": () => new Response(spec, { status: 200, headers: { "content-type": "application/json" } }),
    });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 5000 });
    assertOk(result);

    expect(result.bridges.map(b => b.status)).toEqual(["evaluated", "evaluated", "evaluated", "evaluated", "evaluated"]);
  }, 60_000);

  it("carries a homepage, an llms.txt, a security.txt and a spec that each hold a character outside Latin-1", async () => {
    // V8 writes such text at two bytes a character, and the homepage and llms.txt each crossed twice: at 4.4 MB a
    // document that made 53 MB of evidence, past the snapshot limit.
    const text = (body: string, type: string) => () => new Response(body, { status: 200, headers: { "content-type": type + "; charset=utf-8" } });
    const page = "<!doctype html><html><head><title>Home \u2014</title></head><body><p>" + "word ".repeat(880_000) + "</p></body></html>";
    const llms = "# Example \u2014\n\n> Summary\n\n## Docs\n\n" + "- [Guide](https://example.com/docs/guide): how to call the API\n".repeat(70_000);
    const security = "Contact: mailto:security@example.com\nExpires: 2031-01-01T00:00:00.000Z\n# \u2014\n" + "# a line of the policy file\n".repeat(157_000);
    const spec = JSON.stringify({ openapi: "3.0.3", info: { title: "API \u2014", version: "1" }, paths: Object.fromEntries(
      Array.from({ length: 22_000 }, (_, i) => [`/items/${i}`, { get: { operationId: `get${i}`,
        description: "Returns one of the items of the account, with its fields. ".repeat(2), responses: { 200: { description: "ok" } } } }])) });
    for (const body of [page, llms, security, spec]) expect(body.length).toBeGreaterThan(4_300_000);
    serve({ "/": text(page, "text/html"), "/llms.txt": text(llms, "text/plain"),
      "/.well-known/security.txt": text(security, "text/plain"), "/openapi.json": text(spec, "application/json") });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 5000 });
    assertOk(result);

    expect(result.bridges.map(b => b.status)).toEqual(["evaluated", "evaluated", "evaluated", "evaluated", "evaluated"]);
    expect(result.bridges[1].checks.filter(c => ["openapi_spec", "llms_txt", "security_txt"].includes(c.id)).map(c => c.status)).toEqual(["pass", "pass", "pass"]);
  }, 60_000);

  const operations = { "/items": { get: { operationId: "list", responses: { 200: { description: "ok" } } } } };
  const specWith = (extra: unknown) => () => new Response(
    JSON.stringify({ openapi: "3.0.3", info: { title: "API", version: "1" }, paths: operations, "x-extra": extra }),
    { status: 200, headers: { "content-type": "application/json" } });

  it("leaves only the OpenAPI check unmeasured when a spec holds more containers than the scan inspects", async () => {
    // A body like this once ended the process: the worker could not grow its table of shared evidence near its heap limit.
    serve({ "/openapi.json": specWith(Array.from({ length: 1_150_000 }, () => ({}))) });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 5000 });
    assertOk(result);

    expect(result.bridges.map(b => b.status)).toEqual(["evaluated", "evaluated", "evaluated", "not_evaluated", "evaluated"]);
    expect(result.bridges[3].message).toMatch(/OpenAPI discovery was incomplete/);
    expect(result.bridges[1].checks.find(c => c.id === "openapi_spec")).toMatchObject({
      status: "error", detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
    });
  }, 60_000);

  it("carries a spec of the most containers the scan inspects to later bridges", async () => {
    // The spec itself holds eight containers: the root, info, paths, the path item, its operation, both response maps and the list.
    // The response map keyed 200 counts as one more, for the table V8 keeps for a key that is a whole number.
    serve({ "/openapi.json": specWith(Array.from({ length: 250_000 - 9 }, () => ({}))) });
    const result = await scan(ORIGIN, { registryLookup: false, timeout: 5000 });
    assertOk(result);

    expect(result.bridges.map(b => b.status)).toEqual(["evaluated", "evaluated", "evaluated", "evaluated", "evaluated"]);
    expect(result.bridges[1].checks.find(c => c.id === "openapi_spec")?.status).toBe("pass");
  }, 60_000);
});

// Each of these bodies fits the 5 MiB response limit and once cost a bridge its 128 MiB heap: the bridge went
// unevaluated, the bridges that read its evidence were skipped, and the score was taken over the ones left.
