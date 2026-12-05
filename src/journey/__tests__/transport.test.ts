import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { budgets } from "../contracts.js";
import { createProductTransport } from "../transport.js";

const {lookup, fetcher} = vi.hoisted(() => ({lookup: vi.fn(), fetcher: vi.fn<typeof fetch>()}));
vi.mock("node:dns/promises", () => ({default:{lookup}}));
vi.mock("undici", async (original) => ({...await original<typeof import("undici")>(), fetch: fetcher}));

const url = new URL("https://fixture.example/docs/");
const signal = new AbortController().signal;
beforeEach(() => { lookup.mockReset().mockResolvedValue([{ address:"93.184.216.34", family:4 }]); fetcher.mockReset(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("Journey product requests", () => {
  it("uses a fresh DNS cache and request budget per session, pinned GETs without credentials", async () => {
    vi.stubEnv("OPENAI_API_KEY", "synthetic-secret-canary");
    fetcher.mockImplementation(async () => new Response("ok", {headers: {"content-type":"text/plain"}}));
    const get = createProductTransport(2);
    expect(await get(url, signal)).toMatchObject({status:200, mediaType:"text/plain"});
    await get(url, signal);
    expect(await get(url, signal)).toMatchObject({code:"BUDGET_EXHAUSTED"});
    expect(lookup).toHaveBeenCalledTimes(1);
    await createProductTransport(1)(url, signal);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [address, req] of fetcher.mock.calls) {
      expect(address).toBe(url.href);
      expect(req).toMatchObject({method:"GET", redirect:"manual", dispatcher:expect.anything()});
      expect(Object.keys(req!.headers!)).toEqual(["User-Agent"]);
      expect(req!.body).toBeUndefined();
      expect(JSON.stringify(req!.headers)).not.toContain("synthetic-secret-canary");
    }
  });
  it.each([
    [301, {location:"https://elsewhere.example"}, "REDIRECT_BLOCKED"],
    [403, {"cf-mitigated":"challenge"}, "BOT_BLOCKED"], [200, {"cf-mitigated":"challenge"}, "BOT_BLOCKED"],
    [429, {}, "TARGET_RATE_LIMIT"], [403, {server:"cloudflare"}, undefined],
    [404, {}, undefined], [500, {}, undefined], [503, {server:"cloudflare"}, undefined],
  ] as const)("classifies HTTP %d without reading a body or retrying", async (status, headers, code) => {
    const body = new ReadableStream({pull() { throw new Error("irrelevant body"); }});
    fetcher.mockResolvedValueOnce(new Response(body, {status,headers:headers as Record<string,string>}));
    const result = await createProductTransport()(url, signal);
    expect(result.status).toBe(status);
    expect(result.code).toBe(code);
    expect(result.body.length).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("discards oversized bytes, including bodies without a declared length", async () => {
    const chunk = new Uint8Array(budgets.responseBytes);
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({start(c) { c.enqueue(chunk); c.enqueue(chunk); c.close(); }})));
    expect(await createProductTransport()(url, signal)).toMatchObject({status:200, code:"INCOMPLETE_BODY",body:new Uint8Array()});
  });
  it("aborts a stalled 2xx stream without retaining partial evidence", async () => {
    const cancelled = vi.fn();
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({cancel:cancelled})));
    const stop = new AbortController();
    const pending = createProductTransport()(url, stop.signal);
    await new Promise(resolve => setImmediate(resolve));
    stop.abort();
    expect(await pending).toMatchObject({status:200, code:"CANCELLED"});
    expect(cancelled).toHaveBeenCalledOnce();
  });
  it("stops at a shorter caller deadline even during DNS; a late lookup never starts a GET", async () => {
    let finish!: (value: unknown) => void;
    lookup.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    const result = await createProductTransport()(url, AbortSignal.timeout(25));
    expect(result).toMatchObject({code:"TARGET_TIMEOUT"});
    finish([{address:"93.184.216.34",family:4}]);
    await new Promise(resolve => setImmediate(resolve));
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("rejects mixed private/public DNS and reserved addresses before fetch", async () => {
    lookup.mockResolvedValueOnce([{address:"93.184.216.34"}, {address:"127.0.0.1"}]);
    const get = createProductTransport();
    expect(await get(url, signal)).toMatchObject({code:"SCOPE_DENIED"});
    expect(await get(new URL("https://[2001:db8::1]/docs/"), signal)).toMatchObject({code:"SCOPE_DENIED"});
    expect(fetcher).not.toHaveBeenCalled();
  });
});
