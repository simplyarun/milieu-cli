import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpResponse } from "../../../core/types.js";

vi.mock("../../../utils/http-client.js", () => ({
  httpGet: vi.fn(),
}));

import { checkHttps } from "../https-check.js";
import { httpGet } from "../../../utils/http-client.js";

const mockHttpGet = vi.mocked(httpGet);

function makeSuccess(): HttpResponse {
  return {
    ok: true,
    url: "https://example.com",
    status: 200,
    headers: {},
    body: "",
    redirects: [],
    durationMs: 20,
  };
}

describe("checkHttps", () => {
  beforeEach(() => {
    mockHttpGet.mockReset();
  });

  it("passes when the HEAD request succeeds", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess());
    const result = await checkHttps("example.com");
    expect(result.check.status).toBe("pass");
    expect(result.abort).toBe(false);
  });

  it("recognizes working HTTPS even when the server rejects HEAD", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false, error: { kind: "http_error", statusCode: 405, message: "Method not allowed", url: "https://example.com" },
      response: { status: 405, headers: {}, body: "" },
    });
    expect((await checkHttps("example.com")).check.status).toBe("pass");
  });

  it("aborts without grading HTTPS on DNS failure", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false,
      error: { kind: "dns", message: "DNS resolution failed", url: "https://example.com" },
    });
    const result = await checkHttps("example.com");
    expect(result.check.status).toBe("error");
    expect(result.abort).toBe(true);
    expect(result.abortReason).toBe("dns");
  });

  it.each(["ssrf_blocked", "connection_refused", "timeout", "network_error", "ssl_error"] as const)(
    "only fails a TLS check on TLS evidence (%s)", async kind => {
      mockHttpGet.mockResolvedValue({ ok: false, error: { kind, message: kind, url: "https://example.com" } });
      const result = await checkHttps("example.com");
      expect(result.check.status).toBe(kind === "ssl_error" ? "fail" : "error");
    });

  it("reports error without aborting when the probe was denied by the scan budget", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false,
      error: { kind: "request_budget_exhausted", message: "Scan request budget exhausted", url: "https://example.com" },
    });
    const result = await checkHttps("example.com");
    expect(result.check.status).toBe("error");
    expect(result.abort).toBe(false);
  });
});
