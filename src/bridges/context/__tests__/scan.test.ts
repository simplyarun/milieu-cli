import { describe, it, expect, vi, afterEach } from "vitest";

// Bridge limits are enforced by the worker, so these cases run scan() with real workers; only DNS and the network are stubbed.
vi.mock("../../../utils/ssrf.js", () => ({
  validateDns: vi.fn(async () => ({ safe: true, addresses: ["93.184.216.34"] })),
  isPrivateIp: vi.fn(() => false),
}));

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: (input: unknown, init?: unknown) =>
      (globalThis.fetch as (i: unknown, n?: unknown) => Promise<Response>)(input, init),
  };
});

import { scan } from "../../../core/scan.js";

describe("Context bridge in a real scan", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([40_000, 1_000_000])("stays evaluated and measures the fallback for a documented GET path of %i characters", async length => {
    const spec = JSON.stringify({ openapi: "3.0.3", info: { title: "T", version: "1" },
      paths: { ["/v1/" + "a".repeat(length - 4)]: { get: { responses: { "200": { description: "ok" } } } } } });
    const requested: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(input);
      requested.push(url.href);
      if (url.pathname === "/openapi.json") return new Response(spec, { headers: { "content-type": "application/json" } });
      if (url.pathname === "/api") return new Response("{}", { status: 401,
        headers: { "content-type": "application/json", "www-authenticate": "Bearer", "x-ratelimit-limit": "5" } });
      return new Response("", { status: 404 });
    });
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    const context = report.bridges[4];
    expect(context.status).toBe("evaluated");
    expect(context.checks.find(c => c.id === "context_rate_limit_headers")).toMatchObject({ status: "pass",
      data: { probeSource: "fallback", probeUrl: "https://example.com/api" } });
    expect(context.checks.find(c => c.id === "context_versioning_signal")).toMatchObject({ status: "pass",
      data: { signal: "path", value: null, valueOmitted: true } });
    expect(requested.every(url => url.length <= 8192)).toBe(true);
  }, 60_000);

  it.each(["?subject=", "#"])("stays evaluated for a security.txt mailto contact whose %s part is 1.5M characters", async part => {
    const securityTxt = `Contact: mailto:sec@example.com${part}${"q".repeat(1_500_000)}\nExpires: 2030-01-01T00:00:00Z\n`;
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = new URL(input);
      if (url.pathname === "/") return new Response("<!doctype html><title>Home</title><h1>Home</h1>", { headers: { "content-type": "text/html" } });
      if (url.pathname === "/.well-known/security.txt") return new Response(securityTxt, { headers: { "content-type": "text/plain" } });
      return new Response("", { status: 404 });
    });
    const report = await scan("https://example.com", { silent: true, registryLookup: false });
    expect(report.ok).toBe(true);
    if (!report.ok) return;
    const context = report.bridges[4];
    expect(context.status).toBe("evaluated");
    expect(context.checks.find(c => c.id === "context_contact_info")).toMatchObject({ status: "partial",
      detail: "Contact info found in security.txt (URI exceeds display limit)", data: { email: "sec@example.com", url: null } });
  }, 60_000);
});
