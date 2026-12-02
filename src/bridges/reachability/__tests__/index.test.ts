import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpResponse, ScanContext } from "../../../core/types.js";

vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
}));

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
    expect((await runReachabilityBridge(makeCtx())).abortReason).toBe("ssrf_blocked");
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

describe("origin reachability after transient failures", () => {
  it.each(["https", "http"])("aborts when every %s origin probe fails at transport", async scheme => {
    const baseUrl = scheme + "://example.com";
    mockHttpGet.mockImplementation(async (url, opts) =>
      scheme === "http" && opts?.method === "HEAD" ? makeSuccess(url) :
        { ok: false, error: { kind: "timeout", message: "Timed out", url } });
    const result = await runReachabilityBridge({ ...makeCtx(), baseUrl });
    expect(result).toMatchObject({ abort: true, abortReason: "timeout", score: 0 });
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
});
