import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HttpResponse, HttpSuccess } from "../../../core/types.js";
import { httpGet } from "../../../utils/http-client.js";
import { discoveryGuidance } from "../../../render/discovery-guidance.js";
import { checkMcpEndpoint } from "../mcp.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
const origin = "https://example.com";
const url = origin + "/.well-known/mcp.json";
const json = (value: unknown): HttpSuccess => ({
  ok: true, url, status: 200, headers: { "content-type": "application/json" }, redirects: [],
  body: JSON.stringify(value), durationMs: 1,
});
const missing: HttpResponse = { ok: false, error: { kind: "http_error", message: "missing", url, statusCode: 404 } };
const tool = (name: string) => ({ name, inputSchema: { type: "object" } });
const inspect = (result: HttpResponse, page?: string, index?: string) => checkMcpEndpoint(origin, 100, page, index, result);

describe("MCP declaration inspection", () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it("uses the existing well-known request and identity", async () => {
    vi.mocked(httpGet).mockResolvedValue(missing);
    const { check } = await checkMcpEndpoint(origin, 100);
    expect(httpGet).toHaveBeenCalledWith(url, { timeout: 100, headers: { Accept: "application/json" } });
    expect(check).toMatchObject({ id: "mcp_endpoint", label: "MCP Endpoint", status: "fail", data: { probeState: "absent", statusCode: 404 } });
    expect(check.detail).toContain("/.well-known/mcp.json");
  });
  it("keeps external declarations and external 404s attributed to their own origin", async () => {
    const external = "https://docs.example.org/declaration?opaque=value";
    const responses: HttpResponse[] = [
      { ...json({ tools: [tool("read_catalog")] }), url: external, redirects: [external] },
      { ok: false, error: { kind: "http_error", url: external, statusCode: 404, message: "missing" } },
    ];
    for (const response of responses) {
      const { check } = await inspect(response);
      expect(check).toMatchObject({ status: "error", data: { probeState: "unmeasured", declaration: false,
        finalUrl: "https://docs.example.org/declaration" } });
      expect(JSON.stringify(check)).not.toContain("opaque");
    }
  });
  const canonical = "https://www.example.com/.well-known/mcp.json";
  it("attributes a declaration reached through the site's www redirect", async () => {
    const declared = await inspect({ ...json({ tools: [tool("read_catalog")] }), url: canonical, redirects: [url] });
    expect(declared).toMatchObject({ detected: true, check: { status: "pass", data: { probeState: "declared", finalUrl: canonical } } });
  });
  it("measures a 404 reached through the site's www redirect as absent", async () => {
    const { check } = await inspect({ ok: false, error: { kind: "http_error", url: canonical, statusCode: 404, message: "missing" } });
    expect(check).toMatchObject({ status: "fail", data: { probeState: "absent", finalUrl: canonical, statusCode: 404 } });
  });
  it.each(["https://www.example.com/404", "https://www.example.com/.well-known/mcp.json?from=apex", "http://www.example.com/.well-known/mcp.json"])(
    "leaves a same-site 404 at %s unmeasured", async target => {
      const { check } = await inspect({ ok: false, error: { kind: "http_error", url: target, statusCode: 404, message: "missing" } });
      expect(check).toMatchObject({ status: "error", data: { probeState: "unmeasured" } });
    });
  it.each([{ tools: "garden" }, { mcpServers: {} }, { serverInfo: { name: "x" }, transport: {} },
    { tools: [{}] }, { prompts: [] }, { resources: [{ name: "bad", uri: "not a URI" }] },
    { mcp_version: "1" }, { tools: [{ name: "search_docs", inputSchema: {} }] }, null])(
    "rejects a malformed declaration %j", async value => {
      expect(await inspect(json(value))).toMatchObject({ detected: false, check: { status: "fail", data: {
        probeState: "unrecognized", declaration: false, capabilities: { productActions: false, docsSearch: false },
      } } });
    });
  it.each([
    { mcpServers: { public: { command: "example", args: ["serve"] } } },
    { serverInfo: { name: "fixture" }, transport: { type: "streamable-http", url: origin + "/mcp" } },
    { resources: [{ name: "Catalog", uri: "catalog://items" }] }, { prompts: [{ name: "inspect" }] },
  ])("recognizes populated declarations without inferring capabilities or a connection", async value => {
    expect(await inspect(json(value))).toMatchObject({ detected: true, check: { status: "pass",
      data: { declaration: true, connectionVerified: false, capabilities: { productActions: false, docsSearch: false } } } });
    expect(httpGet).not.toHaveBeenCalled();
  });
  it.each([
    [["search_docs"], false, true], [["read_catalog"], true, false], [["search_docs", "create_order"], true, true],
    [["helper"], false, false],
  ] as const)("independently classifies explicit tools %s", async (names, productActions, docsSearch) => {
    const { check } = await inspect(json({ tools: names.map(tool) }));
    expect(check.data).toMatchObject({ probeState: "declared", capabilities: { productActions, docsSearch } });
    expect(discoveryGuidance(check).join(" ")).toContain("MCP client");
  });
  it("parses no body that names no declaration key, and still reports a measured miss", async () => {
    // A catch-all site answers the well-known path with its ordinary page; parsing a dense one can hold over 20 times its size.
    const body = '{"a":"\u2019","x":[' + "{},".repeat(1000) + "{}]}";
    const parse = vi.spyOn(JSON, "parse");
    try {
      const { check } = await inspect({ ...json({}), body });
      expect(check).toMatchObject({ status: "fail", data: { probeState: "unrecognized" } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
  it("parses no declaration that opens more than 250,000 objects and arrays, and leaves the probe unmeasured", async () => {
    const body = `{"tools":[${JSON.stringify(tool("read_catalog"))}],"x":[${"{},".repeat(250_000)}{}]}`;
    const parse = vi.spyOn(JSON, "parse");
    try {
      const { check, detected } = await inspect({ ...json({}), body });
      expect(detected).toBe(false);
      expect(check).toMatchObject({ status: "error", detail: "MCP declaration probe unmeasured (response too large to inspect)",
        data: { probeState: "unmeasured", declaration: false } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
  it.each(["serverInfo", "mcpServers", "tools", "resources", "prompts"])("still reads a declaration whose %s key is written with unicode escapes", async key => {
    const declarations: Record<string, unknown> = {
      serverInfo: { serverInfo: { name: "x" }, transport: { type: "http", url: "https://example.com/mcp" } },
      mcpServers: { mcpServers: { x: { url: "https://example.com/mcp" } } },
      tools: { tools: [tool("read_catalog")] },
      resources: { resources: [{ name: "x", uri: "https://example.com/r" }] },
      prompts: { prompts: [{ name: "x" }] },
    };
    const body = JSON.stringify(declarations[key]).replace(`"${key}"`, `"\\u${key.charCodeAt(0).toString(16).padStart(4, "0")}${key.slice(1)}"`);
    expect(body).not.toContain(`"${key}"`);
    expect((await inspect({ ...json({}), body })).check.status).toBe("pass");
  });
  it("retains editorial signals from each source as unscored references", async () => {
    const { check, detected } = await inspect(missing, "An article about Model Context Protocol", "mcp-server-sample");
    expect(detected).toBe(false);
    expect(check).toMatchObject({ status: "fail", data: { declaration: false, probeState: "absent",
      references: [{ source: "homepage", signals: ["Model Context Protocol"] }, { source: "llms.txt", signals: ["mcp-server-"] }] } });
    expect(check.detail).toContain("MCP text reference");
    expect((await inspect(missing, "MCP server room")).check.data?.references).toEqual([]);
  });
  it.each(["timeout", "request_budget_exhausted", "body_too_large", "bot_protected"] as const)(
    "leaves endpoint availability unmeasured after %s, retaining text evidence", async kind => {
      const { check } = await inspect({ ok: false, error: { kind, message: "unread", url } }, "modelcontextprotocol.io");
      expect(check).toMatchObject({ status: "error", data: { declaration: false, probeState: "unmeasured", errorKind: kind } });
      expect(check.detail).toContain("unmeasured");
    });
  it.each([{ status: 206 }, { bodyIncomplete: true as const }, { headers: { "content-range": "bytes 0-5/200" } }])(
    "rejects even parseable JSON when response coverage is incomplete", async patch => {
      expect((await inspect({ ...json({ tools: [tool("read_catalog")] }), ...patch })).check.status).toBe("error");
    });
});
