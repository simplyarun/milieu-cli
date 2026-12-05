import { deserialize, serialize } from "node:v8";
import { describe, it, expect } from "vitest";
import { fitsBridgeOutput, oversizedProbe, packEvidence, unpackEvidence } from "../bridge-output.js";
import type { HttpSuccess, SharedState } from "../types.js";

describe("bridge output budgets", () => {
  it("charges repeated text before allocating a snapshot", () => {
    const text = "ordinary description ".repeat(8);
    expect(fitsBridgeOutput({ text }, 300, true)).toBe(true);
    expect(fitsBridgeOutput([text, text], 300, true)).toBe(false);
  });

  it("accounts for shared objects once in snapshots and every time in a JSON report", () => {
    const detail = { summary: "Project catalog entry" };
    expect(fitsBridgeOutput([detail, detail], 180, true)).toBe(true);
    expect(fitsBridgeOutput([detail, detail], 180, false)).toBe(false);
  });

  it("rejects cycles and excessively nested data in report output", () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(fitsBridgeOutput(cyclic, 4096, false)).toBe(false);
    expect(fitsBridgeOutput(cyclic, 4096, true)).toBe(true);
    let deep: unknown = {};
    for (let i = 0; i < 260; i++) deep = [deep];
    expect(fitsBridgeOutput(deep, 48 * 1024 * 1024, true)).toBe(false);
  });

  it("admits shared evidence that V8 serializes under the snapshot limit", () => {
    // Latin-1 text and small integers serialize at about one and two bytes each.
    const page = "<p>Agents read this documentation paragraph about the product.</p>\n".repeat(78_000);
    const llms = "- [Endpoint](https://example.com/docs/x): a documented page\n".repeat(86_000);
    const spec = { paths: { "/items": { get: { parameters: [{ schema: { type: "integer", enum: Array.from({ length: 1_500_000 }, (_, i) => i % 10) } }] } } } };
    const shared = { pageBody: page, pageResponse: { ok: true, body: page }, llmsTxtBody: llms, rootLlmsResponse: { ok: true, body: llms }, openApiSpec: spec };
    const limit = 48 * 1024 * 1024;
    expect(serialize(shared).byteLength).toBeLessThan(limit * 0.7);
    expect(fitsBridgeOutput(shared, limit, true)).toBe(true);
  });

  const answered = (body: string): HttpSuccess =>
    ({ ok: true, url: "https://example.com/", status: 200, headers: {}, body, redirects: [], durationMs: 1 });

  it("writes a body that shared evidence names twice once, and gives it back to both names", () => {
    // V8 writes a string once for each name it has, and the bridge that reads the snapshot holds a copy for each.
    const page = "<p>A documented page \u2014 for agents.</p>\n".repeat(2000);
    const llms = "- [Endpoint](https://example.com/docs/x): a documented page \u2014\n".repeat(2000);
    const shared: SharedState = { pageBody: page, pageResponse: answered(page), llmsTxtBody: llms, rootLlmsResponse: answered(llms) };
    const snapshot = serialize(packEvidence(shared));
    expect(snapshot.byteLength).toBeLessThan(2 * (page.length + llms.length) + 1024);
    // The bridge that packed its evidence still holds it whole.
    expect(shared.pageResponse?.body).toBe(page);
    expect(unpackEvidence(deserialize(snapshot))).toEqual(shared);
  });

  it("leaves a response its body when the body named beside it is another", () => {
    // An llms.txt that was not accepted has no body of its own, and its response still holds what the site served.
    const refused: SharedState = { pageBody: "", pageResponse: answered(""), llmsTxtBody: null, rootLlmsResponse: answered("<html></html>") };
    expect(unpackEvidence(deserialize(serialize(packEvidence(refused))))).toEqual(refused);
    const failed: SharedState = { llmsTxtBody: null,
      rootLlmsResponse: { ok: false, error: { kind: "http_error", message: "HTTP 404", statusCode: 404, url: "https://example.com/llms.txt" } } };
    expect(unpackEvidence(deserialize(serialize(packEvidence(failed))))).toEqual(failed);
    expect(unpackEvidence(deserialize(serialize(packEvidence({}))))).toEqual({});
  });

  it("charges a snapshot at least what V8 allocates for it", () => {
    const samples: unknown[] = [
      { text: "plain ascii ".repeat(10_000) },
      { text: "\u4e2d".repeat(10_000) },
      { latin: "caf\u00e9 ".repeat(10_000) },
      Array.from({ length: 10_000 }, (_, i) => i * 1.5),
      Array.from({ length: 10_000 }, (_, i) => i * 1000),
      Array.from({ length: 10_000 }, () => ({ k: true, n: null })),
      Array.from({ length: 10_000 }, () => [[]]),
      // Short values and keys are mostly tag and length bytes.
      Array.from({ length: 10_000 }, () => ""),
      Array.from({ length: 10_000 }, (_, i) => "v" + (i % 10)),
      Object.fromEntries(Array.from({ length: 10_000 }, (_, i) => ["k" + i, null])),
    ];
    for (const sample of samples) expect(fitsBridgeOutput(sample, serialize(sample).byteLength - 1, true)).toBe(false);
  });

  it("charges every number in a snapshot as the double V8 may write", () => {
    // A packed double array and -0 serialize at nine bytes a value, whatever the value.
    const samples = [Array.from({ length: 10_000 }, (_, i) => i ? 1 : 0.5), Array.from({ length: 10_000 }, () => -0)];
    for (const sample of samples) expect(fitsBridgeOutput(sample, serialize(sample).byteLength - 1, true)).toBe(false);
  });

  it("charges Latin-1 text in a snapshot at one byte a character", () => {
    // Most page and spec text is Latin-1. Charged as two-byte text, ordinary evidence would stop fitting.
    expect(fitsBridgeOutput("\u00e9".repeat(1000), 1100, true)).toBe(true);
    expect(fitsBridgeOutput("\u4e2d".repeat(1000), 1100, true)).toBe(false);
    expect(fitsBridgeOutput("\u00e9".repeat(1000), 1100, false)).toBe(false);
  });

  it("refuses a snapshot that holds more containers than the walk tracks", () => {
    const containers = (count: number) => Array.from({ length: count - 1 }, () => ({}));
    const limit = 48 * 1024 * 1024;
    expect(fitsBridgeOutput(containers(300_000), limit, true)).toBe(true);
    expect(fitsBridgeOutput(containers(300_001), limit, true)).toBe(false);
    // A JSON report keeps no table of the containers it has seen.
    expect(fitsBridgeOutput(containers(300_001), limit, false)).toBe(true);
  });

  it("refuses a probe too large to post as a request that was never sent", () => {
    expect(oversizedProbe("https://example.com/" + "a".repeat(8000), { headers: { accept: "text/html" } })).toBeUndefined();
    const url = "https://example.com/" + "a".repeat(40_000);
    expect(oversizedProbe(url, undefined)).toEqual({
      ok: false, error: { kind: "unknown", message: "Probe exceeds the analysis output limit", url: url.slice(0, 2048) },
    });
    expect(oversizedProbe("https://example.com/", { headers: { cookie: "c".repeat(40_000) } })).toMatchObject({ ok: false, error: { kind: "unknown" } });
  });
});
