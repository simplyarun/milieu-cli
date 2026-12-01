import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock ora - create a mock spinner object
const mockSpinner = {
  start: vi.fn().mockReturnThis(),
  stop: vi.fn(),
  fail: vi.fn(),
  text: "",
};
vi.mock("ora", () => ({
  default: vi.fn(() => mockSpinner),
}));

// Mock bridge runners
vi.mock("../../bridges/index.js", () => ({
  runReachabilityBridge: vi.fn(),
  runStandardsBridge: vi.fn(),
  runSeparationBridge: vi.fn(),
  runSchemaBridge: vi.fn(() => ({
    id: 4, name: "Schema", status: "evaluated", score: 50, scoreLabel: "partial", checks: [], durationMs: 10,
  })),
  runContextBridge: vi.fn(() => ({
    id: 5, name: "Context", status: "evaluated", score: 30, scoreLabel: "partial", checks: [], durationMs: 10,
  })),
}));

// Mock version module
vi.mock("../version.js", () => ({
  getVersion: vi.fn(() => "0.1.0"),
}));

// The real http-client (used by the budget-exhaustion block) calls undici's own
// fetch; route it back to the stubbed global fetch so those stubs intercept it.
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return {
    ...actual,
    fetch: (input: unknown, init?: unknown) =>
      (globalThis.fetch as (i: unknown, n?: unknown) => Promise<Response>)(input, init),
  };
});

// Mock utils
vi.mock("../../utils/index.js", () => ({
  normalizeUrl: vi.fn((url: string) => ({
    ok: true,
    href: url,
    domain: "example.com",
    baseUrl: url,
  })),
  extractDomain: vi.fn(() => "example.com"),
}));

import { scan } from "../scan.js";
import { normalizeUrl } from "../../utils/index.js";
import ora from "ora";
import {
  runReachabilityBridge,
  runStandardsBridge,
  runSeparationBridge,
  runSchemaBridge,
  runContextBridge,
} from "../../bridges/index.js";

import type { BridgeResult, ScanResult, ScanOutcome } from "../types.js";

/** Narrow a scan outcome to a success, failing the test if it isn't one. */
function assertOk(outcome: ScanOutcome): asserts outcome is ScanResult {
  expect(outcome.ok).toBe(true);
}

const mockBridge1Normal: BridgeResult = {
  id: 1,
  name: "Reachability",
  status: "evaluated",
  score: 85,
  scoreLabel: "pass",
  checks: [
    { id: "https", label: "HTTPS available", status: "pass" },
    { id: "http_status", label: "HTTP status 200", status: "pass" },
  ],
  durationMs: 230,
};

const mockBridge2Normal: BridgeResult = {
  id: 2,
  name: "Standards",
  status: "evaluated",
  score: 63,
  scoreLabel: "partial",
  checks: [
    { id: "openapi", label: "OpenAPI spec", status: "pass" },
    { id: "llms_txt", label: "llms.txt", status: "fail" },
  ],
  durationMs: 1450,
};

const mockBridge3Normal: BridgeResult = {
  id: 3,
  name: "Separation",
  status: "evaluated",
  score: null,
  scoreLabel: null,
  checks: [
    { id: "api_presence", label: "API presence", status: "pass" },
    { id: "dev_docs", label: "Developer docs", status: "pass" },
    { id: "sdk_refs", label: "SDK references", status: "pass" },
    { id: "webhooks", label: "Webhook support", status: "fail" },
  ],
  durationMs: 320,
};

const mockBridge1Abort: BridgeResult = {
  id: 1,
  name: "Reachability",
  status: "evaluated",
  score: 0,
  scoreLabel: "fail",
  checks: [
    {
      id: "https",
      label: "HTTPS available",
      status: "fail",
      detail: "DNS resolution failed",
    },
  ],
  durationMs: 50,
  abort: true,
  abortReason: "dns",
};

describe("scan", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSpinner.text = "";
    mockSpinner.start.mockReturnThis();
  });

  it("runs bridges sequentially and returns correct overall score", async () => {
    vi.mocked(runReachabilityBridge).mockResolvedValue(mockBridge1Normal);
    vi.mocked(runStandardsBridge).mockResolvedValue(mockBridge2Normal);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    const result = await scan("https://example.com");
    assertOk(result);

    expect(result.bridges).toHaveLength(5);
    // Overall score = Math.round((85 + 63 + 50 + 30) / 4) = 57
    expect(result.overallScore).toBe(57);
    expect(result.overallScoreLabel).toBe("partial");
    expect(runReachabilityBridge).toHaveBeenCalledOnce();
    expect(runStandardsBridge).toHaveBeenCalledOnce();
    expect(runSeparationBridge).toHaveBeenCalledOnce();
  });

  it("marks all remaining bridges as not evaluated when Bridge 1 aborts", async () => {
    vi.mocked(runReachabilityBridge).mockResolvedValue(mockBridge1Abort);

    const result = await scan("https://example.com");
    assertOk(result);

    expect(runStandardsBridge).not.toHaveBeenCalled();
    expect(runSeparationBridge).not.toHaveBeenCalled();
    expect(vi.mocked(runSchemaBridge)).not.toHaveBeenCalled();
    expect(vi.mocked(runContextBridge)).not.toHaveBeenCalled();
    expect(result.bridges[0].abort).toBe(true);
    expect(result.bridges.slice(1).every(b => b.status === "not_evaluated")).toBe(true);
    expect(result.bridges.slice(1).every(b => b.score === null && b.scoreLabel === null)).toBe(true);
    expect(result.overallScore).toBe(0);
  });

  it("averages only non-null scores (excludes Bridge 3)", async () => {
    const bridge1 = { ...mockBridge1Normal, score: 90 as number | null, scoreLabel: "pass" as const };
    const bridge2 = { ...mockBridge2Normal, score: 70 as number | null, scoreLabel: "partial" as const };
    vi.mocked(runReachabilityBridge).mockResolvedValue(bridge1);
    vi.mocked(runStandardsBridge).mockResolvedValue(bridge2);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    const result = await scan("https://example.com");
    assertOk(result);

    // Math.round((90 + 70 + 50 + 30) / 4) = 60
    expect(result.overallScore).toBe(60);
    expect(result.overallScoreLabel).toBe("partial");
  });

  it("starts spinner and stops on success", async () => {
    vi.mocked(runReachabilityBridge).mockResolvedValue(mockBridge1Normal);
    vi.mocked(runStandardsBridge).mockResolvedValue(mockBridge2Normal);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    await scan("https://example.com");

    expect(mockSpinner.start).toHaveBeenCalledOnce();
    expect(mockSpinner.stop).toHaveBeenCalledOnce();
    expect(mockSpinner.fail).not.toHaveBeenCalled();
  });

  it("returns a scan_failed outcome (never throws) when a bridge rejects", async () => {
    const testError = new Error("connection refused");
    vi.mocked(runReachabilityBridge).mockRejectedValue(testError);

    const outcome = await scan("https://example.com");

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.kind).toBe("scan_failed");
      expect(outcome.error.message).toContain("connection refused");
    }
    expect(mockSpinner.fail).toHaveBeenCalledWith("Scan failed");
    expect(mockSpinner.stop).not.toHaveBeenCalled();
  });

  it("returns an invalid_url outcome for an unparseable URL", async () => {
    vi.mocked(normalizeUrl).mockReturnValueOnce({ ok: false, error: "bad url" });
    const outcome = await scan("https://name:secret@example.com");
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.kind).toBe("invalid_url");
      expect(outcome.error.message).not.toContain("secret");
    }
    expect(runReachabilityBridge).not.toHaveBeenCalled();
  });

  it.each([{ timeout: 0 }, { timeout: 2 ** 31 }, { maxRequests: NaN }, { maxConcurrency: 0.5 }])(
    "rejects invalid scan options before starting requests: %o", async options => {
      const outcome = await scan("example.com", options);
      expect(outcome).toMatchObject({ ok: false, error: { kind: "scan_failed" } });
      expect(runReachabilityBridge).not.toHaveBeenCalled();
    },
  );

  it("passes isSilent to ora when options.silent is true", async () => {
    vi.mocked(runReachabilityBridge).mockResolvedValue(mockBridge1Normal);
    vi.mocked(runStandardsBridge).mockResolvedValue(mockBridge2Normal);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    await scan("https://example.com", { silent: true });

    expect(vi.mocked(ora)).toHaveBeenCalledWith(
      expect.objectContaining({ isSilent: true }),
    );
  });

  it("passes isSilent false by default", async () => {
    vi.mocked(runReachabilityBridge).mockResolvedValue(mockBridge1Normal);
    vi.mocked(runStandardsBridge).mockResolvedValue(mockBridge2Normal);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    await scan("https://example.com");

    expect(vi.mocked(ora)).toHaveBeenCalledWith(
      expect.objectContaining({ isSilent: false }),
    );
  });
});

describe("scan incomplete flag", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports incomplete: false and scannedOrigin when no requests were denied", async () => {
    vi.mocked(runReachabilityBridge).mockResolvedValue(mockBridge1Normal);
    vi.mocked(runStandardsBridge).mockResolvedValue(mockBridge2Normal);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    const result = await scan("https://example.com");
    assertOk(result);

    expect(result.incomplete).toBe(false);
    expect(result.requestContext).toEqual({ timeoutMs: 10_000, maxConcurrency: 8, maxRequests: 150, started: 0, denied: 0 });
    expect(result.scannedOrigin).toBe("https://example.com");
  });
});

// Real http-client, mocked DNS: lets a bridge mock consume the scan budget.
vi.mock("../../utils/ssrf.js", () => ({
  validateDns: vi.fn(async () => ({ safe: true, ip: "93.184.216.34" })),
}));
import { httpGet } from "../../utils/http-client.js";

describe("scan incomplete flag under budget exhaustion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 404 })));
  });

  it("reports incomplete: true when the request budget denies a probe", async () => {
    vi.mocked(runReachabilityBridge).mockImplementation(async () => {
      await httpGet("https://example.com/first");   // consumes the whole budget
      await httpGet("https://example.com/denied");  // denied
      return mockBridge1Normal;
    });
    vi.mocked(runStandardsBridge).mockResolvedValue(mockBridge2Normal);
    vi.mocked(runSeparationBridge).mockResolvedValue(mockBridge3Normal);

    const result = await scan("https://example.com", { maxRequests: 1, timeout: 8400, maxConcurrency: 2 });
    assertOk(result);

    expect(result.incomplete).toBe(true);
    expect(result.requestContext).toEqual({ timeoutMs: 8400, maxConcurrency: 2, maxRequests: 1, started: 1, denied: 1 });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});
