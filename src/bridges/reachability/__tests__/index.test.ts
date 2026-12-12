import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpErrorKind, HttpResponse, HttpSuccess, ScanContext } from "../../../core/types.js";

vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
}));
// Only the real client loaded through importActual reaches these two modules.
const undiciFetch = vi.hoisted(() => vi.fn());
vi.mock("undici", async (importOriginal) => ({ ...await importOriginal<typeof import("undici")>(), fetch: undiciFetch }));
vi.mock("../../../utils/ssrf.js", () => ({ validateDns: vi.fn(async () => ({ safe: true, addresses: ["93.184.216.34"] })) }));

import { robotsInventoryLines } from "../../../render/robots-inventory.js";
import { runReachabilityBridge } from "../index.js";
import { httpGet } from "../../../utils/http-client.js";

const mockHttpGet = vi.mocked(httpGet);

function makeCtx(): ScanContext {
  return {
    url: "https://example.com",
    domain: "example.com",
    baseUrl: "https://example.com",
    options: { timeout: 5000 },
    shared: {},
  };
}

function makeSuccess(url: string): HttpResponse {
  return { ok: true, url, status: 200, headers: {}, body: "<html></html>", redirects: [], durationMs: 10 };
}

function makeBudgetDenied(url: string): HttpResponse {
  return {
    ok: false,
    error: { kind: "request_budget_exhausted", message: "Scan request budget exhausted", url },
  };
}

describe("runReachabilityBridge under request-budget exhaustion", () => {
  beforeEach(() => {
    mockHttpGet.mockReset();
  });

  it("reports error (not false pass) for page-dependent checks when the page GET is denied", async () => {
    // HEAD succeeds (no abort); every subsequent GET is budget-denied.
    mockHttpGet.mockImplementation(async (url: string, opts?: { method?: string }) => {
      if (opts?.method === "HEAD") return makeSuccess(url);
      return makeBudgetDenied(url);
    });

    const result = await runReachabilityBridge(makeCtx());
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));

    expect(result.abort).toBeUndefined();
    expect(result.message).toContain("1 of 11 eligible checks measured");
    expect(byId.http_status.status).toBe("error");
    // Meta robots and X-Robots-Tag cannot be measured without the page —
    // an unmeasured surface must not award free passes.
    expect(byId.meta_robots.status).toBe("error");
    expect(byId.x_robots_tag.status).toBe("error");
    expect(byId.robots_txt.status).toBe("error");
    expect(byId.robots_txt.data?.directiveInventory).toEqual({ coverage: "unavailable" });
    expect(robotsInventoryLines(byId.robots_txt).join(" ")).toContain("unavailable");
  });

  it("reports page controls as unmeasured on a failed page request", async () => {
    mockHttpGet.mockImplementation(async (url: string, opts?: { method?: string }) => {
      if (opts?.method === "HEAD") return makeSuccess(url);
      return {
        ok: false,
        error: { kind: "http_error", message: "HTTP 500", statusCode: 500, url },
      };
    });

    const result = await runReachabilityBridge(makeCtx());
    const byId = Object.fromEntries(result.checks.map((c) => [c.id, c]));

    expect(byId.meta_robots.status).toBe("error");
    expect(byId.x_robots_tag.status).toBe("error");
    expect(byId.crawler_policy_gptbot.status).toBe("error");
  });

  it("uses the scanned origin for robots.txt and retains its port for the HTTPS probe", async () => {
    const baseUrl = "http://example.com:8080";
    mockHttpGet.mockImplementation(async (url, opts) => opts?.method === "HEAD"
      ? { ok: false, error: { kind: "ssl_error", message: "TLS unavailable", url } }
      : makeSuccess(url));

    const result = await runReachabilityBridge({ ...makeCtx(), baseUrl });
    expect(result.abort).toBeUndefined();
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([
      "https://example.com:8080", baseUrl, baseUrl + "/robots.txt",
    ]);
  });

  it("aborts immediately when SSRF policy blocks the target", async () => {
    mockHttpGet.mockResolvedValue({ ok: false, error: {
      kind: "ssrf_blocked", message: "Blocked address", url: "https://example.com",
    } });
    expect(await runReachabilityBridge(makeCtx())).toMatchObject({
      abort: true, abortReason: "ssrf_blocked", score: null, scoreLabel: null,
      checks: [{ id: "https_available", status: "error" }],
    });
    expect(mockHttpGet).toHaveBeenCalledTimes(1);
  });
});

describe("robots declarations by purpose", () => {
  async function withRobots(body: string, partial?: "interrupted" | "ranged") {
    mockHttpGet.mockReset();
    mockHttpGet.mockImplementation(async url => url.endsWith("/robots.txt") ? {
      ...makeSuccess(url), ok: true, url, status: 200, headers: { "content-type": "text/plain", ...(partial === "ranged" && { "content-range": "bytes 0-21/90" }) }, body,
      ...(partial === "interrupted" && { bodyIncomplete: true }), redirects: [], durationMs: 1,
    } : makeSuccess(url));
    const bridge = await runReachabilityBridge(makeCtx());
    // Each request uses the normal scanner identity; no per-token HTTP probes.
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual(["https://example.com", "https://example.com", "https://example.com/robots.txt"]);
    expect(mockHttpGet.mock.calls.every(([, options]) => !options?.headers)).toBe(true);
    return { bridge, robots: bridge.checks.find(c => c.id === "robots_txt")! };
  }
  it.each(["allow", "disallow"] as const)("preserves opposite user-directed and training rules (%s user)", async userRule => {
    const trainingRule = userRule === "allow" ? "disallow" : "allow";
    const common = "User-agent: *\nDisallow: /archive\nUser-agent: GPTBot\n" + trainingRule + ": /";
    const { bridge, robots } = await withRobots(common + "\nUser-agent: ChatGPT-User\n" + userRule + ": /");
    const withoutUserRule = await withRobots(common);
    expect(bridge.score).toBe(withoutUserRule.bridge.score);
    expect(bridge.checks.map(c => c.id)).toEqual(withoutUserRule.bridge.checks.map(c => c.id));
    expect(robots.data?.directiveInventory).toMatchObject({ coverage: "parsed", agents: expect.arrayContaining([
      { token: "ChatGPT-User", purpose: "user-directed", matchedToken: "ChatGPT-User", ruleCount: 1, rules: [{ type: userRule, path: "/" }] },
      { token: "GPTBot", purpose: "training", matchedToken: "GPTBot", ruleCount: 1, rules: [{ type: trainingRule, path: "/" }] },
      { token: "Claude-SearchBot", purpose: "search", matchedToken: "*", ruleCount: 1, rules: [{ type: "disallow", path: "/archive" }] },
    ]) });
    const lines = robotsInventoryLines(robots).join("\n");
    expect(lines).toContain("ChatGPT-User: " + userRule + " /");
    expect(lines).toContain("search · OAI-SearchBot (wildcard group): disallow /archive");
    expect(lines).toContain("Actual access depends");
  });
  it.each(["interrupted", "ranged"] as const)("withholds declarations from a %s file", async coverage => {
    const { robots } = await withRobots("User-agent: *\nAllow: /", coverage);
    expect(robots.data?.directiveInventory).toEqual({ coverage: "incomplete" });
    expect(robotsInventoryLines(robots).join(" ")).toContain("complete /robots.txt");
  });
});

describe("robots.txt Sitemap lines handed to Standards", () => {
  const text = (url: string): HttpSuccess => ({ ok: true, url, status: 200, headers: { "content-type": "text/plain" },
    body: "User-agent: *\nAllow: /\nSitemap: https://example.com/a.xml", redirects: [], durationMs: 1 });
  const failed = (kind: HttpErrorKind, statusCode?: number) => (url: string): HttpResponse =>
    ({ ok: false, error: { kind, message: kind, url, ...(statusCode && { statusCode }) } });
  async function handedOn(robots: (url: string) => HttpResponse) {
    mockHttpGet.mockReset();
    mockHttpGet.mockImplementation(async url => url.endsWith("/robots.txt") ? robots(url) : makeSuccess(url));
    const ctx = makeCtx();
    const bridge = await runReachabilityBridge(ctx);
    return { shared: ctx.shared, check: bridge.checks.find(c => c.id === "robots_txt")! };
  }

  // A file that was cut or never read may declare a sitemap the scan did not see.
  it.each<[string, (url: string) => HttpResponse]>([
    ["interrupted", url => ({ ...text(url), bodyIncomplete: true })],
    ["ranged", url => ({ ...text(url), headers: { "content-type": "text/plain", "content-range": "bytes 0-58/900000" } })],
    ["larger than the read limit", failed("body_too_large", 200)],
    ["refused by the request budget", makeBudgetDenied],
    ["answered with HTTP 503", failed("http_error", 503)],
    ["timed out", failed("timeout")],
  ])("reports the list as cut when robots.txt was %s", async (_, robots) => {
    const { shared, check } = await handedOn(robots);
    expect(check.status).toBe("error");
    expect(shared.robotsSitemapsCut).toBe(true);
  });

  it.each<[string, (url: string) => HttpResponse, string[]]>([
    ["absent", failed("http_error", 404), []],
    ["an HTML page", makeSuccess, []],
    ["read in full", text, ["https://example.com/a.xml"]],
  ])("reports the list as whole when robots.txt was %s", async (_, robots, sitemaps) => {
    const { shared } = await handedOn(robots);
    expect(shared.robotsSitemaps).toEqual(sitemaps);
    expect(shared.robotsSitemapsCut).toBeUndefined();
  });
});

describe("origin reachability after transient failures", () => {
  it("does not grade an origin when DNS blocks the GETs after a timed-out HEAD", async () => {
    mockHttpGet.mockImplementation(async (url, opts) => ({
      ok: false, error: { kind: opts?.method === "HEAD" ? "timeout" : "ssrf_blocked", message: "Unavailable", url },
    }));
    expect(await runReachabilityBridge(makeCtx())).toMatchObject({
      abort: true, abortReason: "ssrf_blocked", score: null, scoreLabel: null,
    });
  });

  it("keeps the origin's HTTPS success when a redirect target is blocked", async () => {
    mockHttpGet.mockImplementation(async (url, opts) => opts?.method === "HEAD" ? makeSuccess(url) : {
      ok: false, error: { kind: "ssrf_blocked", message: "Blocked", url: "https://redirect.example/" },
    });
    const bridge = await runReachabilityBridge(makeCtx());
    expect(bridge.abort).toBeUndefined();
    expect(bridge.checks.slice(0, 3).map(c => c.status)).toEqual(["pass", "error", "error"]);
    expect(bridge.score).toBe(100);
  });

  it.each(["https", "http"])("aborts when every %s origin probe fails at transport", async scheme => {
    const baseUrl = scheme + "://example.com";
    mockHttpGet.mockImplementation(async (url, opts) =>
      scheme === "http" && opts?.method === "HEAD" ? makeSuccess(url) :
        { ok: false, error: { kind: "timeout", message: "Timed out", url } });
    const result = await runReachabilityBridge({ ...makeCtx(), baseUrl });
    expect(result).toMatchObject({ abort: true, abortReason: "timeout", score: null, scoreLabel: null });
  });

  it.each(["budget", "challenge", "redirect"] as const)("withholds a transport abort for a %s", async observed => {
    mockHttpGet.mockImplementation(async url => {
      if (url.endsWith("/robots.txt")) {
        if (observed === "budget") return makeBudgetDenied(url);
        if (observed === "challenge") return { ok: false, error: { kind: "bot_protected", statusCode: 403, message: "Challenge", url } };
        return { ok: false, error: { kind: "timeout", message: "Timed out after redirect", url: url + "/redirected" } };
      }
      return { ok: false, error: { kind: "timeout", message: "Timed out", url } };
    });
    expect((await runReachabilityBridge(makeCtx())).abort).toBeUndefined();
  });

  it.each(["EHOSTDOWN", "ENETDOWN", "EADDRNOTAVAIL", "ECONNABORTED", "EPROTO"])(
    "aborts when every connection fails with %s", async code => {
      const { httpGet: realHttpGet } = await vi.importActual<typeof import("../../../utils/http-client.js")>("../../../utils/http-client.js");
      undiciFetch.mockReset().mockRejectedValue(new TypeError("fetch failed", { cause: { code } }));
      // The retry adds only a 2-second wait to each probe; classification decides the abort.
      mockHttpGet.mockImplementation((url, opts) => realHttpGet(url, { ...opts, retry: false }));
      expect(await runReachabilityBridge(makeCtx())).toMatchObject({
        abort: true, abortReason: code === "EPROTO" ? "ssl_error" : "network_error", score: null, scoreLabel: null,
      });
    });
});
