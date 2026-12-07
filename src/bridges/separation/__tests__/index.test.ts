import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Check, CheckStatus, ContentSource, ScanContext } from "../../../core/types.js";
import type { DeveloperDocsResult } from "../developer-docs.js";

// Mock all 4 check modules
vi.mock("../api-presence.js", () => ({
  checkApiPresence: vi.fn(),
}));
vi.mock("../developer-docs.js", () => ({
  checkDeveloperDocs: vi.fn(),
}));
vi.mock("../sdk-references.js", () => ({
  checkSdkReferences: vi.fn(),
}));
vi.mock("../webhook-support.js", () => ({
  checkWebhookSupport: vi.fn(),
}));

import { runSeparationBridge } from "../index.js";
import { checkApiPresence } from "../api-presence.js";
import { checkDeveloperDocs } from "../developer-docs.js";
import { checkSdkReferences } from "../sdk-references.js";
import { checkWebhookSupport } from "../webhook-support.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeCheck(status: CheckStatus, id = "test_check"): Check {
  return { id, label: "Test Check", status };
}

function makeDevDocsResult(
  status: CheckStatus,
  pages: ContentSource[] = [],
): DeveloperDocsResult {
  return {
    check: makeCheck(status, "developer_docs"),
    pages,
  };
}

function makeCtx(overrides?: Partial<ScanContext>): ScanContext {
  return {
    url: "https://example.com",
    domain: "example.com",
    baseUrl: "https://example.com",
    options: { timeout: 5000 },
    shared: {},
    ...overrides,
  };
}

function setupAllPass(devDocsPages: ContentSource[] = []): void {
  vi.mocked(checkApiPresence).mockReturnValue(
    makeCheck("pass", "api_presence"),
  );
  vi.mocked(checkDeveloperDocs).mockResolvedValue(
    makeDevDocsResult("pass", devDocsPages),
  );
  vi.mocked(checkSdkReferences).mockReturnValue(
    makeCheck("pass", "sdk_references"),
  );
  vi.mocked(checkWebhookSupport).mockReturnValue(
    makeCheck("pass", "webhook_support"),
  );
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runSeparationBridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns BridgeResult with id 3, name Separation, status evaluated", async () => {
    setupAllPass();
    const result = await runSeparationBridge(makeCtx());
    expect(result.id).toBe(3);
    expect(result.name).toBe("Separation");
    expect(result.status).toBe("evaluated");
  });

  it("returns score null (not a number)", async () => {
    setupAllPass();
    const result = await runSeparationBridge(makeCtx());
    expect(result.score).toBeNull();
  });

  it("returns scoreLabel null (not a string)", async () => {
    setupAllPass();
    const result = await runSeparationBridge(makeCtx());
    expect(result.scoreLabel).toBeNull();
  });

  it("returns exactly 4 checks in order: api_presence, developer_docs, sdk_references, webhook_support", async () => {
    setupAllPass();
    const result = await runSeparationBridge(makeCtx());
    expect(result.checks).toHaveLength(4);
    const ids = result.checks.map((c) => c.id);
    expect(ids).toEqual([
      "api_presence",
      "developer_docs",
      "sdk_references",
      "webhook_support",
    ]);
  });

  it("passes ctx.shared.openApiDetected to checkApiPresence as first argument", async () => {
    setupAllPass();
    const ctx = makeCtx({ shared: { openApiDetected: true } });
    await runSeparationBridge(ctx);
    expect(checkApiPresence).toHaveBeenCalledWith(
      true,
      expect.any(Array),
      expect.any(Object),
      expect.any(Boolean),
      expect.any(String),
      ctx.baseUrl,
    );
  });

  it("passes ContentSource[] to checkApiPresence, checkSdkReferences, and checkWebhookSupport", async () => {
    setupAllPass();
    const ctx = makeCtx({ shared: { pageBody: "<html>test</html>" } });
    await runSeparationBridge(ctx);

    // All three pure-function checks receive the same ContentSource[] array
    const expectedSources: ContentSource[] = [
      { content: "<html>test</html>", source: "homepage" },
    ];

    // checkApiPresence: 2nd arg is ContentSource[], 4th is graphqlDetected
    expect(checkApiPresence).toHaveBeenCalledWith(
      expect.anything(),
      expectedSources.map(source => expect.objectContaining(source)),
      expect.any(Object),
      expect.any(Boolean),
      expect.any(String),
      ctx.baseUrl,
    );
    // checkSdkReferences: 1st arg is ContentSource[]
    expect(checkSdkReferences).toHaveBeenCalledWith(expectedSources.map(source => expect.objectContaining(source)), expect.any(Object));
    // checkWebhookSupport: 1st arg is ContentSource[], 2nd is options
    expect(checkWebhookSupport).toHaveBeenCalledWith(expectedSources.map(source => expect.objectContaining(source)), expect.objectContaining({
      pageHeaders: expect.any(Object),
    }));
  });

  it("still passes pageBody to checkDeveloperDocs as 2nd argument", async () => {
    setupAllPass();
    const ctx = makeCtx({ shared: { pageBody: "<html>test</html>", pageUrl: "https://example.org/landing/" } });
    await runSeparationBridge(ctx);
    expect(checkDeveloperDocs).toHaveBeenCalledWith(
      expect.any(String),
      "<html>test</html>",
      expect.anything(),
      "https://example.org/landing/",
      undefined,
    );
  });

  it("passes ctx.shared.pageHeaders to checkApiPresence as third argument", async () => {
    setupAllPass();
    const headers = { "x-request-id": "abc123" };
    const ctx = makeCtx({ shared: { pageHeaders: headers } });
    await runSeparationBridge(ctx);
    expect(checkApiPresence).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Array),
      headers,
      expect.any(Boolean),
      expect.any(String),
      ctx.baseUrl,
    );
  });

  it("passes ctx.baseUrl to checkDeveloperDocs as first argument", async () => {
    setupAllPass();
    const ctx = makeCtx({ baseUrl: "https://api.example.com" });
    await runSeparationBridge(ctx);
    expect(checkDeveloperDocs).toHaveBeenCalledWith(
      "https://api.example.com",
      expect.any(String),
      expect.anything(),
      null,
      undefined,
    );
  });

  it("passes ctx.options.timeout to checkDeveloperDocs as third argument", async () => {
    setupAllPass();
    const ctx = makeCtx({ options: { timeout: 8000 } });
    await runSeparationBridge(ctx);
    expect(checkDeveloperDocs).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      8000,
      null,
      undefined,
    );
  });

  it("defaults pageBody to empty string when ctx.shared.pageBody is undefined", async () => {
    setupAllPass();
    const ctx = makeCtx(); // shared: {} -- no pageBody
    await runSeparationBridge(ctx);
    // Empty pageBody means no homepage ContentSource is added
    expect(checkSdkReferences).toHaveBeenCalledWith([], expect.any(Object));
    expect(checkWebhookSupport).toHaveBeenCalledWith([], expect.any(Object));
    expect(checkDeveloperDocs).toHaveBeenCalledWith(
      expect.any(String),
      "",
      expect.anything(),
      null,
      undefined,
    );
  });

  it("defaults pageHeaders to {} when ctx.shared.pageHeaders is undefined", async () => {
    setupAllPass();
    const ctx = makeCtx(); // shared: {} -- no pageHeaders
    await runSeparationBridge(ctx);
    expect(checkApiPresence).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(Array),
      {},
      expect.any(Boolean),
      expect.any(String),
      ctx.baseUrl,
    );
  });

  it("defaults openApiDetected to false when ctx.shared.openApiDetected is undefined", async () => {
    setupAllPass();
    const ctx = makeCtx(); // shared: {} -- no openApiDetected
    await runSeparationBridge(ctx);
    expect(checkApiPresence).toHaveBeenCalledWith(
      false,
      expect.any(Array),
      expect.any(Object),
      expect.any(Boolean),
      expect.any(String),
      ctx.baseUrl,
    );
  });

  it("returns durationMs as a number >= 0", async () => {
    setupAllPass();
    const result = await runSeparationBridge(makeCtx());
    expect(typeof result.durationMs).toBe("number");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  // --- ContentSource assembly tests ---

  it("assembles ContentSource[] with homepage, llmsTxtBody, and devDocs pages", async () => {
    const devPages: ContentSource[] = [
      { content: "docs content", source: "/docs" },
    ];
    setupAllPass(devPages);
    const ctx = makeCtx({
      shared: {
        pageBody: "<html>homepage</html>",
        llmsTxtBody: "llms.txt content",
      },
    });
    await runSeparationBridge(ctx);

    const expectedSources: ContentSource[] = [
      { content: "<html>homepage</html>", source: "homepage" },
      { content: "llms.txt content", source: "llms.txt" },
      { content: "docs content", source: "/docs" },
    ];

    expect(checkSdkReferences).toHaveBeenCalledWith(expectedSources.map(source => expect.objectContaining(source)), expect.any(Object));
    expect(checkWebhookSupport).toHaveBeenCalledWith(expectedSources.map(source => expect.objectContaining(source)), expect.any(Object));
    expect(checkApiPresence).toHaveBeenCalledWith(
      expect.anything(),
      expectedSources.map(source => expect.objectContaining(source)),
      expect.any(Object),
      expect.any(Boolean),
      expect.any(String),
      ctx.baseUrl,
    );
  });

  it("omits llmsTxtBody from ContentSource[] when null", async () => {
    setupAllPass();
    const ctx = makeCtx({
      shared: { pageBody: "<html>homepage</html>" },
    });
    await runSeparationBridge(ctx);

    const expectedSources: ContentSource[] = [
      { content: "<html>homepage</html>", source: "homepage" },
    ];

    expect(checkSdkReferences).toHaveBeenCalledWith(expectedSources.map(source => expect.objectContaining(source)), expect.any(Object));
  });

  it("passes OpenAPI webhook flags and pageHeaders to checkWebhookSupport", async () => {
    setupAllPass();
    const ctx = makeCtx({
      shared: {
        pageBody: "<html>test</html>",
        pageHeaders: { link: '<https://hub.example.com>; rel="hub"' },
        openApiHasWebhooks: true,
        openApiHasCallbacks: false,
      },
    });
    await runSeparationBridge(ctx);
    expect(checkWebhookSupport).toHaveBeenCalledWith(
      expect.any(Array),
      {
        pageHeaders: { link: '<https://hub.example.com>; rel="hub"' },
        openApiHasWebhooks: true,
        openApiHasCallbacks: false,
      },
    );
  });

  it("defaults OpenAPI webhook flags to false when not in shared context", async () => {
    setupAllPass();
    const ctx = makeCtx(); // shared: {} — no OpenAPI flags
    await runSeparationBridge(ctx);
    expect(checkWebhookSupport).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({
        openApiHasWebhooks: false,
        openApiHasCallbacks: false,
      }),
    );
  });

  it("reports missing signals as unmeasured only when the homepage or a delivered docs page was not read in full", async () => {
    const page = { ok: true as const, url: "https://example.com/", status: 200, headers: {}, body: "<p>Home</p>", redirects: [], durationMs: 1 };
    const denied = { requestedUrl: "https://example.com/api/docs", response: { ok: false as const, error: {
      kind: "http_error" as const, statusCode: 403, message: "HTTP 403 Forbidden", url: "https://example.com/api/docs" } } };
    const truncated = { requestedUrl: "https://example.com/docs", response: { ...page, url: "https://example.com/docs", body: "", bodyIncomplete: true as const } };
    const statuses = async (shared: ScanContext["shared"], docs: NonNullable<DeveloperDocsResult["routeSources"]>["docs"] = []) => {
      vi.mocked(checkApiPresence).mockReturnValue(makeCheck("fail", "api_presence"));
      vi.mocked(checkDeveloperDocs).mockResolvedValue({ check: { ...makeCheck("fail", "developer_docs"),
        data: { fetchesComplete: !docs.length } }, pages: [], routeSources: { homeLinks: [], docs } });
      vi.mocked(checkSdkReferences).mockReturnValue(makeCheck("fail", "sdk_references"));
      vi.mocked(checkWebhookSupport).mockReturnValue(makeCheck("pass", "webhook_support"));
      return (await runSeparationBridge(makeCtx({ shared }))).checks.map(check => [check.status, check.detail]);
    };
    const complete = { pageBody: page.body, pageResponse: page };
    const unread = "One or more sources for this check could not be fully inspected.";
    expect(await statuses(complete)).toEqual([
      ["fail", undefined], ["fail", undefined], ["fail", undefined], ["pass", undefined]]);
    // A denied docs probe delivers no content, so it cannot hide a signal the complete homepage lacks.
    expect(await statuses(complete, [denied])).toEqual([
      ["fail", undefined], ["fail", undefined], ["fail", undefined], ["pass", undefined]]);
    expect(await statuses({})).toEqual([
      ["error", unread], ["fail", undefined], ["error", unread], ["pass", undefined]]);
    expect(await statuses(complete, [{ ...denied, response: { ok: false, error: { ...denied.response.error, kind: "body_too_large" } } }])).toEqual([
      ["error", unread], ["fail", undefined], ["error", unread], ["pass", undefined]]);
    expect(await statuses(complete, [denied, truncated])).toEqual([
      ["error", unread], ["fail", undefined], ["error", unread], ["pass", undefined]]);
    const pdf = "application/pdf";
    const oversizedPdf = { ...denied, response: { ok: false as const, error: {
      ...denied.response.error, kind: "body_too_large" as const, contentType: pdf, statusCode: 200 } } };
    const truncatedPdf = { ...truncated, response: { ...truncated.response, headers: { "content-type": pdf } } };
    for (const doc of [oversizedPdf, truncatedPdf]) {
      expect(await statuses(complete, [doc])).toEqual(await statuses(complete));
    }
    const refusedRedirect = { ...denied, response: { ...denied.response, error: { ...denied.response.error,
      statusCode: 302, message: "Redirect outside the allowed origins" } } };
    expect(await statuses(complete, [refusedRedirect])).toEqual(await statuses(complete));
    expect(await statuses(complete, [{ ...refusedRedirect, linked: true }])).toEqual([
      ["error", unread], ["fail", undefined], ["error", unread], ["pass", undefined]]);
    expect(await statuses({ pageBody: "", pageResponse: { ...page, body: "", bodyIncomplete: true }, pageOverHtmlLimit: true })).toEqual([
      ["error", "Homepage markup exceeds the parser's inspection limit"], ["fail", undefined],
      ["error", "Homepage markup exceeds the parser's inspection limit"], ["pass", undefined]]);
  });

  it("reports a missing link signal as unmeasured when a source's link inventory left links out", async () => {
    const page = { ok: true as const, url: "https://example.com/", status: 200, headers: {}, body: "<p>Home</p>", redirects: [], durationMs: 1 };
    const homeDocument = { links: [], markdownAlternates: [], linksCut: true, headings: "", text: "Home", webhookSignals: new Set<string>(),
      passwordForm: false, hasForm: false };
    vi.mocked(checkApiPresence).mockReturnValue(makeCheck("fail", "api_presence"));
    vi.mocked(checkDeveloperDocs).mockResolvedValue({ check: makeCheck("fail", "developer_docs"), pages: [],
      routeSources: { homeLinks: [], homeDocument, docs: [] } });
    vi.mocked(checkSdkReferences).mockReturnValue(makeCheck("fail", "sdk_references"));
    vi.mocked(checkWebhookSupport).mockReturnValue(makeCheck("fail", "webhook_support"));
    const statuses = async (document: typeof homeDocument) => {
      vi.mocked(checkDeveloperDocs).mockResolvedValue({ check: makeCheck("fail", "developer_docs"), pages: [],
        routeSources: { homeLinks: [], homeDocument: document, docs: [] } });
      return (await runSeparationBridge(makeCtx({ shared: { pageBody: page.body, pageResponse: page } }))).checks.map(check => check.status);
    };
    // Webhook signals are read from the markup itself, which was read in full.
    expect(await statuses(homeDocument)).toEqual(["error", "fail", "error", "fail"]);
    expect(await statuses({ ...homeDocument, linksCut: false })).toEqual(["fail", "fail", "fail", "fail"]);
  });

});
