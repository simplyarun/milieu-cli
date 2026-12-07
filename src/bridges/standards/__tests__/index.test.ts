import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CheckStatus, HttpResponse, ScanContext } from "../../../core/types.js";

// Mock all check modules
vi.mock("../openapi.js", () => ({
  checkOpenApi: vi.fn(),
  withRegistry: vi.fn(result => result),
}));
vi.mock("../llms-txt.js", () => ({
  checkLlmsTxt: vi.fn(),
  checkLlmsFullTxt: vi.fn(),
}));
vi.mock("../mcp.js", () => ({
  checkMcpEndpoint: vi.fn(),
  MCP_PATH: "/.well-known/mcp.json",
}));
vi.mock("../json-ld.js", () => ({
  checkJsonLd: vi.fn(),
  extractJsonLdBlocks: vi.fn(() => ({ blockCount: 0, blocks: [], truncated: false, schemaOrgTypes: [], schemaOrgTypesTruncated: false })),
  jsonLdScripts: vi.fn(() => []),
}));
vi.mock("../schema-org.js", () => ({
  checkSchemaOrg: vi.fn(),
  itemtypes: vi.fn(() => []),
}));
vi.mock("../well-known.js", async importOriginal => ({
  ...await importOriginal<typeof import("../well-known.js")>(),
  checkSecurityTxt: vi.fn(),
}));
vi.mock("../graphql.js", () => ({
  checkGraphql: vi.fn(),
}));
vi.mock("../sitemap.js", () => ({
  checkSitemap: vi.fn(),
}));
vi.mock("../markdown-negotiation.js", () => ({
  checkMarkdownNegotiation: vi.fn(),
}));
vi.mock("../a2a-agent-card.js", () => ({
  checkA2aAgentCard: vi.fn(),
}));
vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
}));

import { runStandardsBridge } from "../index.js";
import { checkOpenApi, withRegistry } from "../openapi.js";
import { checkLlmsTxt, checkLlmsFullTxt } from "../llms-txt.js";
import { checkMcpEndpoint } from "../mcp.js";
import { checkJsonLd } from "../json-ld.js";
import { checkSchemaOrg } from "../schema-org.js";
import { checkSecurityTxt } from "../well-known.js";
import { checkGraphql } from "../graphql.js";
import { checkSitemap } from "../sitemap.js";
import { checkMarkdownNegotiation } from "../markdown-negotiation.js";
import { checkA2aAgentCard } from "../a2a-agent-card.js";
import { httpGet } from "../../../utils/http-client.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCheck(status: CheckStatus, id = "test_check") {
  return { id, label: "Test Check", status };
}

function makeCtx(overrides?: Partial<ScanContext>): ScanContext {
  return {
    url: "https://example.com",
    domain: "example.com",
    baseUrl: "https://example.com",
    options: { timeout: 5000 },
    shared: { pageBody: "" },
    ...overrides,
  };
}

/** Canned response for the orchestrator's single /.well-known/mcp.json fetch */
const mcpDiscovery404: HttpResponse = {
  ok: false,
  error: { kind: "http_error", message: "HTTP 404 Not Found", statusCode: 404, url: "https://example.com/.well-known/mcp.json" },
};

function setupAllPass(): void {
  vi.mocked(httpGet).mockResolvedValue(mcpDiscovery404);
  vi.mocked(checkOpenApi).mockResolvedValue({
    check: makeCheck("pass", "openapi_spec"),
    detected: true,
    hasWebhooks: false,
    hasCallbacks: false,
    specText: null,
  });
  vi.mocked(checkGraphql).mockResolvedValue({
    check: makeCheck("pass", "graphql_endpoint"),
    detected: true,
  });
  vi.mocked(checkSitemap).mockResolvedValue({
    check: makeCheck("pass", "sitemap"),
    urls: ["https://example.com/page1"],
    apiRelevantUrls: [],
  });
  vi.mocked(checkMarkdownNegotiation).mockResolvedValue({
    check: makeCheck("pass", "markdown_negotiation"),
    supported: true,
  });
  vi.mocked(checkLlmsTxt).mockResolvedValue({ check: makeCheck("pass", "llms_txt"), body: "# Example\n\nContent here" });
  vi.mocked(checkLlmsFullTxt).mockResolvedValue(
    makeCheck("pass", "llms_full_txt"),
  );
  vi.mocked(checkMcpEndpoint).mockResolvedValue({
    check: makeCheck("pass", "mcp_endpoint"),
    detected: true,
  });
  vi.mocked(checkJsonLd).mockReturnValue(makeCheck("pass", "json_ld"));
  vi.mocked(checkSchemaOrg).mockReturnValue(makeCheck("pass", "schema_org"));
  vi.mocked(checkSecurityTxt).mockResolvedValue(
    { check: makeCheck("pass", "security_txt"), body: "Contact: mailto:test@example.com" },
  );
  vi.mocked(checkA2aAgentCard).mockResolvedValue(makeCheck("pass", "standards_a2a_agent_card"));
}

function setupAllFail(): void {
  vi.mocked(httpGet).mockResolvedValue(mcpDiscovery404);
  vi.mocked(checkOpenApi).mockResolvedValue({
    check: makeCheck("fail", "openapi_spec"),
    detected: false,
    hasWebhooks: false,
    hasCallbacks: false,
    specText: null,
  });
  vi.mocked(checkGraphql).mockResolvedValue({
    check: makeCheck("fail", "graphql_endpoint"),
    detected: false,
  });
  vi.mocked(checkSitemap).mockResolvedValue({
    check: makeCheck("fail", "sitemap"),
    urls: [],
    apiRelevantUrls: [],
  });
  vi.mocked(checkMarkdownNegotiation).mockResolvedValue({
    check: makeCheck("fail", "markdown_negotiation"),
    supported: false,
  });
  vi.mocked(checkLlmsTxt).mockResolvedValue({ check: makeCheck("fail", "llms_txt"), body: null });
  vi.mocked(checkLlmsFullTxt).mockResolvedValue(
    makeCheck("fail", "llms_full_txt"),
  );
  vi.mocked(checkMcpEndpoint).mockResolvedValue({
    check: makeCheck("fail", "mcp_endpoint"),
    detected: false,
  });
  vi.mocked(checkJsonLd).mockReturnValue(makeCheck("fail", "json_ld"));
  vi.mocked(checkSchemaOrg).mockReturnValue(makeCheck("fail", "schema_org"));
  vi.mocked(checkSecurityTxt).mockResolvedValue(
    { check: makeCheck("fail", "security_txt"), body: null },
  );
  vi.mocked(checkA2aAgentCard).mockResolvedValue(makeCheck("fail", "standards_a2a_agent_card"));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runStandardsBridge", () => {
  it("keeps a local miss and skips the registry when lookup is disabled", async () => {
    setupAllFail();
    vi.mocked(withRegistry).mockClear();
    const ctx = makeCtx({ options: { registryLookup: false } });
    const bridge = await runStandardsBridge(ctx);
    expect(withRegistry).not.toHaveBeenCalled();
    expect(bridge.checks.find(check => check.id === "openapi_spec")?.status).toBe("fail");
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns BridgeResult with id 2, name Standards, status evaluated", async () => {
    setupAllPass();
    const result = await runStandardsBridge(makeCtx());
    expect(result.id).toBe(2);
    expect(result.name).toBe("Standards");
    expect(result.status).toBe("evaluated");
  });

  it("includes all 11 checks in result.checks array", async () => {
    setupAllPass();
    const result = await runStandardsBridge(makeCtx());
    expect(result.checks).toHaveLength(11);
    const ids = result.checks.map((c) => c.id);
    expect(ids).toEqual([
      "openapi_spec",
      "graphql_endpoint",
      "sitemap",
      "markdown_negotiation",
      "llms_txt",
      "llms_full_txt",
      "mcp_endpoint",
      "json_ld",
      "schema_org",
      "security_txt",
      "standards_a2a_agent_card",
    ]);
  });

  it("returns score 100 and scoreLabel pass when all 11 checks pass", async () => {
    setupAllPass();
    const result = await runStandardsBridge(makeCtx());
    expect(result.score).toBe(100);
    expect(result.scoreLabel).toBe("pass");
  });

  it("returns score 35 and scoreLabel partial when 4 pass + 7 fail (weighted)", async () => {
    // openapi(2)+graphql(1)+sitemap(2)+markdown(1) = 6/17 = 35% → partial (>=30)
    vi.mocked(checkOpenApi).mockResolvedValue({
      check: makeCheck("pass", "openapi_spec"),
      detected: true,
      hasWebhooks: false,
      hasCallbacks: false,
      specText: null,
    });
    vi.mocked(checkGraphql).mockResolvedValue({
      check: makeCheck("pass", "graphql_endpoint"),
      detected: true,
    });
    vi.mocked(checkSitemap).mockResolvedValue({
      check: makeCheck("pass", "sitemap"),
      urls: [],
      apiRelevantUrls: [],
    });
    vi.mocked(checkMarkdownNegotiation).mockResolvedValue({
      check: makeCheck("pass", "markdown_negotiation"),
      supported: true,
    });
    vi.mocked(checkLlmsTxt).mockResolvedValue({ check: makeCheck("fail", "llms_txt"), body: null });
    vi.mocked(checkLlmsFullTxt).mockResolvedValue(
      makeCheck("fail", "llms_full_txt"),
    );
    vi.mocked(checkMcpEndpoint).mockResolvedValue({
      check: makeCheck("fail", "mcp_endpoint"),
      detected: false,
    });
    vi.mocked(checkJsonLd).mockReturnValue(makeCheck("fail", "json_ld"));
    vi.mocked(checkSchemaOrg).mockReturnValue(makeCheck("fail", "schema_org"));
    vi.mocked(checkSecurityTxt).mockResolvedValue(
      { check: makeCheck("fail", "security_txt"), body: null },
    );
    vi.mocked(checkA2aAgentCard).mockResolvedValue(makeCheck("fail", "standards_a2a_agent_card"));

    const result = await runStandardsBridge(makeCtx());
    expect(result.score).toBe(35);
    expect(result.scoreLabel).toBe("partial");
  });

  it("returns score 0 and scoreLabel fail when all 11 checks fail", async () => {
    setupAllFail();
    const result = await runStandardsBridge(makeCtx());
    expect(result.score).toBe(0);
    expect(result.scoreLabel).toBe("fail");
  });

  it("returns score 29 and scoreLabel fail for 2 pass + 2 partial + 7 fail (weighted)", async () => {
    // openapi(2)+llms_txt(2) pass=4, llms_full(0.5)+mcp(0.5) partial=1 → 5/17 = 29%
    vi.mocked(checkOpenApi).mockResolvedValue({
      check: makeCheck("pass", "openapi_spec"),
      detected: true,
      hasWebhooks: false,
      hasCallbacks: false,
      specText: null,
    });
    vi.mocked(checkGraphql).mockResolvedValue({
      check: makeCheck("fail", "graphql_endpoint"),
      detected: false,
    });
    vi.mocked(checkSitemap).mockResolvedValue({
      check: makeCheck("fail", "sitemap"),
      urls: [],
      apiRelevantUrls: [],
    });
    vi.mocked(checkMarkdownNegotiation).mockResolvedValue({
      check: makeCheck("fail", "markdown_negotiation"),
      supported: false,
    });
    vi.mocked(checkLlmsTxt).mockResolvedValue({ check: makeCheck("pass", "llms_txt"), body: "# Example\n\nContent here" });
    vi.mocked(checkLlmsFullTxt).mockResolvedValue(
      makeCheck("partial", "llms_full_txt"),
    );
    vi.mocked(checkMcpEndpoint).mockResolvedValue({
      check: makeCheck("partial", "mcp_endpoint"),
      detected: false,
    });
    vi.mocked(checkJsonLd).mockReturnValue(makeCheck("fail", "json_ld"));
    vi.mocked(checkSchemaOrg).mockReturnValue(makeCheck("fail", "schema_org"));
    vi.mocked(checkSecurityTxt).mockResolvedValue(
      { check: makeCheck("fail", "security_txt"), body: null },
    );
    vi.mocked(checkA2aAgentCard).mockResolvedValue(makeCheck("fail", "standards_a2a_agent_card"));

    const result = await runStandardsBridge(makeCtx());
    expect(result.score).toBe(29);
    expect(result.scoreLabel).toBe("fail");
  });

  it("sets ctx.shared.openApiDetected to true when OpenAPI found", async () => {
    setupAllPass(); // checkOpenApi returns detected: true
    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.openApiDetected).toBe(true);
  });

  it("sets ctx.shared.openApiDetected to false when OpenAPI not found", async () => {
    setupAllFail(); // checkOpenApi returns detected: false
    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.openApiDetected).toBe(false);
  });

  it("reports missing and incomplete homepage inputs as unmeasured", async () => {
    setupAllFail();
    for (const shared of [{}, { pageBody: "<html>", pageResponse: { ok: true as const, url: "https://example.com",
      status: 206, redirects: [], headers: {}, durationMs: 1, body: "<html>" } }]) {
      const result = await runStandardsBridge(makeCtx({ shared }));
      for (const id of ["json_ld", "schema_org"]) expect(result.checks.find(check => check.id === id)?.status).toBe("error");
    }
  });

  it("returns durationMs as a number >= 0", async () => {
    setupAllPass();
    const result = await runStandardsBridge(makeCtx());
    expect(typeof result.durationMs).toBe("number");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("stores llmsTxtBody in ctx.shared when llms.txt has content", async () => {
    setupAllPass();
    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.llmsTxtBody).toBe("# Example\n\nContent here");
  });

  it("stores null llmsTxtBody in ctx.shared when llms.txt not found", async () => {
    setupAllFail();
    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.llmsTxtBody).toBeNull();
  });

  it("stores the homepage's Terms link in ctx.shared, resolved against the page it was read from", async () => {
    setupAllFail();
    const ctx = makeCtx({ shared: { pageUrl: "https://example.com/en/", pageBody: '<a href="legal/terms">Terms</a>' } });
    await runStandardsBridge(ctx);
    expect(ctx.shared.pageTermsUrl).toBe("https://example.com/en/legal/terms");
    const none = makeCtx({ shared: { pageBody: '<a href="/pricing">Pricing</a>' } });
    await runStandardsBridge(none);
    expect(none.shared.pageTermsUrl).toBeNull();
    const external = makeCtx({ shared: { pageUrl: "https://other.test/", pageBody: '<a href="/terms">Terms</a>' } });
    await runStandardsBridge(external);
    expect(external.shared.pageTermsUrl).toBeNull();
  });

  it("stores what the contact check reports of security.txt in ctx.shared, and not the file", async () => {
    setupAllPass();
    const body = "# policy\n".repeat(1000) + "Contact: mailto:test@example.com\nExpires: 2031-01-01T00:00:00.000Z\n";
    vi.mocked(checkSecurityTxt).mockResolvedValue({ check: makeCheck("pass", "security_txt"), body });
    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.securityTxtContact).toEqual({
      detail: "Contact info found in security.txt: mailto:test@example.com", data: { email: "test@example.com", url: null },
    });
    expect(JSON.stringify(ctx.shared)).not.toContain("# policy");
    setupAllFail();
    const none = makeCtx();
    await runStandardsBridge(none);
    expect(none.shared.securityTxtContact).toBeNull();
  });

  it("stores openApiHasWebhooks and openApiHasCallbacks in ctx.shared", async () => {
    vi.mocked(checkOpenApi).mockResolvedValue({
      check: makeCheck("pass", "openapi_spec"),
      detected: true,
      hasWebhooks: true,
      hasCallbacks: true,
      specText: null,
    });
    vi.mocked(checkGraphql).mockResolvedValue({ check: makeCheck("pass", "graphql_endpoint"), detected: true });
    vi.mocked(checkSitemap).mockResolvedValue({ check: makeCheck("pass", "sitemap"), urls: [], apiRelevantUrls: [] });
    vi.mocked(checkMarkdownNegotiation).mockResolvedValue({ check: makeCheck("pass", "markdown_negotiation"), supported: true });
    vi.mocked(checkLlmsTxt).mockResolvedValue({ check: makeCheck("pass", "llms_txt"), body: null });
    vi.mocked(checkLlmsFullTxt).mockResolvedValue(makeCheck("pass", "llms_full_txt"));
    vi.mocked(checkMcpEndpoint).mockResolvedValue({ check: makeCheck("pass", "mcp_endpoint"), detected: true });
    vi.mocked(checkJsonLd).mockReturnValue(makeCheck("pass", "json_ld"));
    vi.mocked(checkSchemaOrg).mockReturnValue(makeCheck("pass", "schema_org"));
    vi.mocked(checkSecurityTxt).mockResolvedValue({ check: makeCheck("pass", "security_txt"), body: null });
    vi.mocked(checkA2aAgentCard).mockResolvedValue(makeCheck("pass", "standards_a2a_agent_card"));

    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.openApiHasWebhooks).toBe(true);
    expect(ctx.shared.openApiHasCallbacks).toBe(true);
  });

  it("stores false for webhook flags when no spec found", async () => {
    setupAllFail();
    const ctx = makeCtx();
    await runStandardsBridge(ctx);
    expect(ctx.shared.openApiHasWebhooks).toBe(false);
    expect(ctx.shared.openApiHasCallbacks).toBe(false);
  });

  it("passes pageBody and llmsTxtBody to MCP check in Phase 2", async () => {
    setupAllPass();
    const ctx = makeCtx({ shared: { pageBody: "<html>test</html>" } });
    await runStandardsBridge(ctx);
    expect(checkMcpEndpoint).toHaveBeenCalledWith(
      "https://example.com",
      5000,
      "<html>test</html>",
      "# Example\n\nContent here",
      mcpDiscovery404,
    );
  });

  it("fetches /.well-known/mcp.json exactly once and feeds it to the MCP check", async () => {
    setupAllPass();
    await runStandardsBridge(makeCtx());

    expect(httpGet).toHaveBeenCalledTimes(1);
    expect(httpGet).toHaveBeenCalledWith(
      "https://example.com/.well-known/mcp.json",
      { timeout: 5000, headers: { Accept: "application/json" } },
    );
    const mcpArgs = vi.mocked(checkMcpEndpoint).mock.calls[0];
    expect(mcpArgs[4]).toBe(mcpDiscovery404);
  });
});

describe("error-status checks are excluded from scoring", () => {
  it("does not count an error check in the numerator or denominator", async () => {
    setupAllPass();
    // GraphQL probe was budget-denied: unmeasured, must not drag the score.
    vi.mocked(checkGraphql).mockResolvedValue({
      check: makeCheck("error", "graphql_endpoint"),
      detected: false,
    });

    const result = await runStandardsBridge(makeCtx());
    expect(result.score).toBe(100);
  });
});
