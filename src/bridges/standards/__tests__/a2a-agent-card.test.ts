import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpResponse } from "../../../core/types.js";
vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
import { httpGet } from "../../../utils/http-client.js";
import { checkA2aAgentCard } from "../a2a-agent-card.js";

const mockHttpGet = vi.mocked(httpGet);
function makeSuccess(body: string): HttpResponse {
  return { ok: true, url: "https://example.com/.well-known/agent.json", status: 200, headers: {}, body, redirects: [], durationMs: 50 };
}
function make404(): HttpResponse {
  return { ok: false, error: { kind: "http_error", message: "HTTP 404", statusCode: 404, url: "https://example.com/.well-known/agent.json" } };
}

describe("checkA2aAgentCard", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });
  it("returns pass with valid JSON", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess(JSON.stringify({name: 'Agent', supportedInterfaces: [{url: 'https://example.com/a2a'}]})));
    const result = await checkA2aAgentCard("https://example.com");
    expect(result.id).toBe("standards_a2a_agent_card");
    expect(result.status).toBe("pass");
  });
  it("falls back to a legacy card", async () => {
    mockHttpGet.mockResolvedValueOnce(make404()).mockResolvedValueOnce(makeSuccess('{"name":"Agent","url":"https://example.com/a2a"}'));
    const result = await checkA2aAgentCard("https://example.com");
    expect(result.status).toBe("pass");
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual(["https://example.com/.well-known/agent-card.json", "https://example.com/.well-known/agent.json"]);
  });
  it("rejects unrelated JSON", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess('{"name":"ordinary page metadata"}'));
    expect((await checkA2aAgentCard("https://example.com")).status).toBe("fail");
  });
  it("returns fail with invalid JSON", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("not json"));
    expect((await checkA2aAgentCard("https://example.com")).status).toBe("fail");
  });
  it.each([["neither a name nor a url", '"a"'], ["a name but no url", '"name"'], ["a url but no name", '"url"']])(
    "parses no body that names %s, and still reports a measured miss", async (_label, key) => {
      // A catch-all site answers both card paths with the same page; parsing a dense one can hold over 20 times its size.
      const body = `{${key}:"\u2019","x":[` + "{},".repeat(1000) + "{}]}";
      mockHttpGet.mockResolvedValue(makeSuccess(body));
      const parse = vi.spyOn(JSON, "parse");
      try {
        expect(await checkA2aAgentCard("https://example.com")).toMatchObject({ status: "fail", data: { measured: true } });
        expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
      } finally {
        parse.mockRestore();
      }
    },
  );
  it("parses no card that opens more than 250,000 objects and arrays, and leaves discovery incomplete", async () => {
    const card = (rest: string) => `{"name":"Agent","url":"https://example.com/a2a",${rest}}`;
    const body = card(`"x":[${"{},".repeat(250_000)}{}]`);
    mockHttpGet.mockResolvedValue(makeSuccess(body));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await checkA2aAgentCard("https://example.com")).toMatchObject({ status: "error", detail: "A2A Agent Card discovery incomplete" });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
    // A brace or a bracket in a string opens nothing, whatever is escaped before it.
    for (const text of ["{[".repeat(200_000), '\\\"' + "{".repeat(300_000)]) {
      mockHttpGet.mockResolvedValue(makeSuccess(card(`"x":"${text}"`)));
      expect((await checkA2aAgentCard("https://example.com")).status).toBe("pass");
    }
    // A string that ends in an escaped backslash has ended.
    mockHttpGet.mockResolvedValue(makeSuccess(card(`"y":"\\\\","x":[${"{},".repeat(250_000)}{}]`)));
    expect((await checkA2aAgentCard("https://example.com")).status).toBe("error");
  });
  it("counts the list or the table V8 keeps for keys that are whole numbers", async () => {
    // The card and its list are two containers, each counted as 16: the bound is 4,000,000.
    const status = async (unit: string, units: number) => {
      mockHttpGet.mockResolvedValue(makeSuccess(`{"name":"Agent","url":"https://example.com/a2a","x":[${(unit + ",").repeat(units - 1)}${unit}]}`));
      return (await checkA2aAgentCard("https://example.com")).status;
    };
    const cases: [string, number][] = [
      // A list as long as the highest key: 16 and 35.
      ['{"34":1}', 78_430], ['{"\\u0033\\u0034":1}', 78_430], ['{"3\\u0034":1}', 78_430],
      // A key of 35 or more on its own is kept in a table, counted as one more container.
      ['{"35":1}', 124_999], ['{"200":{}}', 83_332],
      // 22 keys make a list of up to 575.
      [`{${Array.from({ length: 22 }, (_, i) => `"${553 + i}":1`).join(",")}}`, 6_768],
      // Each object's keys are its own: a list of 35 around a table.
      ['{"34":{"300":1}}', 48_192],
    ];
    for (const [unit, most] of cases) expect([unit, await status(unit, most), await status(unit, most + 1)]).toEqual([unit, "pass", "error"]);
    // A whole number that is not a key, or not a number V8 keeps as an index, costs nothing more.
    for (const unit of ['{"a":"34"}', '{"34a":1}', '{"034":1}', '{"-3":1}', '{"3.4":1}', '{"12345678901":1}', '{"\\u0041":1}']) expect([unit, await status(unit, 249_998)]).toEqual([unit, "pass"]);
  });
  it("still reads a card whose keys are written with unicode escapes", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess('{"\\u006eame":"Agent","\\u0075rl":"https://example.com/a2a"}'));
    expect((await checkA2aAgentCard("https://example.com")).status).toBe("pass");
  });
  it("returns fail on 404", async () => {
    mockHttpGet.mockResolvedValue(make404());
    expect((await checkA2aAgentCard("https://example.com")).status).toBe("fail");
  });
});

describe("checkA2aAgentCard under request-budget exhaustion", () => {
  it("reports error when the probe was denied", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false as const,
      error: { kind: "request_budget_exhausted" as const, message: "Scan request budget exhausted", url: "https://example.com/.well-known/agent.json" },
    });
    const check = await checkA2aAgentCard("https://example.com");
    expect(check.status).toBe("error");
  });
});

it("preserves a transient canonical read when the legacy path is absent", async () => {
  mockHttpGet.mockResolvedValueOnce({ ok: false, error: { kind: "timeout", url: "https://example.com/.well-known/agent-card.json", message: "Timed out" } }).mockResolvedValue(make404());
  expect(await checkA2aAgentCard("https://example.com")).toMatchObject({ status: "error", data: { statusCode: null } });
});
