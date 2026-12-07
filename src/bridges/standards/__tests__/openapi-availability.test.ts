import { describe, it, expect, vi, beforeEach } from "vitest";
import { httpGet } from "../../../utils/http-client.js";
import { checkOpenApi } from "../openapi.js";
import { makeSuccess, make404, make401, make403, makeOpenApiJson } from "./openapi-fixtures.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
const mockHttpGet = vi.mocked(httpGet);

describe("Protected and registry-listed OpenAPI contracts", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  it("looks up the provider without its leading www or trailing root dot", async () => {
    mockHttpGet.mockImplementation(async raw => {
      const url = new URL(raw);
      return url.origin === "https://api.apis.guru" && url.pathname === "/v2/example.com.json"
        ? makeSuccess({ body: JSON.stringify({ apis: { example: { swaggerUrl: "https://example.com/api.json" } } }) })
        : make404();
    });
    expect((await checkOpenApi("https://www.example.com.")).check.data).toMatchObject({ registryState: "listed" });
  });

  // --- 401/403 Detection Tests ---

  it("does not infer a spec from site-wide authentication, even with a challenge", async () => {
    mockHttpGet.mockResolvedValue({ ...make401(), response: { status: 401, headers: { "www-authenticate": "Bearer" }, body: "" } });
    expect(await checkOpenApi("https://example.com")).toMatchObject({ detected: false, check: { status: "error" } });
  });

  it("keeps registry availability and policy separate from self-hosted evidence", async () => {
    mockHttpGet.mockImplementation(async url => url.startsWith("https://api.apis.guru/") ?
      { ok: false, error: { kind: "timeout", message: "deadline", url } } : make404());
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "fail", data: { registryState: "unavailable" } });
    mockHttpGet.mockImplementation(async url => url.startsWith("https://api.apis.guru/") ?
      makeSuccess({ body: "<html>Maintenance</html>" }) : make404());
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "fail", data: { registryState: "unavailable" } });
    mockHttpGet.mockClear();
    expect((await checkOpenApi("https://example.com", undefined, [], false)).check).toMatchObject({ status: "fail", data: { registryState: "disabled" } });
    expect(mockHttpGet.mock.calls.some(([url]) => url.startsWith("https://api.apis.guru/"))).toBe(false);
  });

  it("returns partial with protected:true for 401 on spec path", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return make401();
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.detected).toBe(true);
    expect(result.check.data).toMatchObject({
      protected: true,
      path: "/openapi.json",
    });
    expect(result.check.detail).toContain("authentication");
  });

  it("returns partial with protected:true for 403 on spec path", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/swagger.json")) {
        return make403();
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.detected).toBe(true);
    expect(result.check.data).toMatchObject({
      protected: true,
      path: "/swagger.json",
    });
  });

  it("direct spec hit wins over 401 on another path", async () => {
    const body = makeOpenApiJson("3.0.0", { "/test": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return make401();
      }
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ path: "/swagger.json" });
    expect(result.check.data).not.toHaveProperty("protected");
  });

  it("401 on doc UI path (/docs) is NOT reported as protected", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return {
          ok: false,
          error: {
            kind: "http_error" as const,
            message: "HTTP 401 Unauthorized",
            statusCode: 401,
            url,
          },
        };
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("error");
    expect(result.detected).toBe(false);
  });

  it("bot-protected 403 (Cloudflare) is NOT reported as protected", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return {
          ok: false,
          error: {
            kind: "bot_protected" as const,
            message: "Bot protection detected",
            statusCode: 403,
            url,
          },
        };
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("error");
    expect(result.detected).toBe(false);
  });

  it("does not grade a truncated but syntactically valid contract", async () => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(
      makeSuccess({ body: makeOpenApiJson(), bodyIncomplete: true }),
    );
    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("error");
    expect(result.specText).toBeNull();
  });

  // --- APIs.guru Registry Tests ---

  it("returns partial when APIs.guru registry finds a spec for the domain", async () => {
    const registryBody = JSON.stringify({
      apis: {
        "example.com": {
          swaggerUrl: "https://api.apis.guru/v2/specs/example.com/v1/openapi.json",
          swaggerYamlUrl: "https://api.apis.guru/v2/specs/example.com/v1/openapi.yaml",
        },
      },
    });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.includes("apis.guru")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: registryBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.detected).toBe(true);
    expect(result.check.detail).toContain("APIs.guru");
    expect(result.check.data).toMatchObject({
      specUrl: "https://api.apis.guru/v2/specs/example.com/v1/openapi.json",
      registry: "apis.guru",
    });
    expect(result.hasWebhooks).toBe(false);
    expect(result.hasCallbacks).toBe(false);
    expect(result.specText).toBeNull();
  });

  it("falls back to swaggerYamlUrl when swaggerUrl is absent in registry response", async () => {
    const registryBody = JSON.stringify({
      apis: {
        "example.com": {
          swaggerYamlUrl: "https://api.apis.guru/v2/specs/example.com/v1/openapi.yaml",
        },
      },
    });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.includes("apis.guru")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: registryBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("partial");
    expect(result.check.data).toMatchObject({
      specUrl: "https://api.apis.guru/v2/specs/example.com/v1/openapi.yaml",
    });
  });

  it("direct spec hit wins over APIs.guru (registry is last resort)", async () => {
    const specBody = makeOpenApiJson("3.1.0", { "/users": {} });
    const registryBody = JSON.stringify({
      apis: { "example.com": { swaggerUrl: "https://api.apis.guru/v2/specs/example.com/v1/openapi.json" } },
    });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({ url, headers: { "content-type": "application/json" }, body: specBody });
      }
      if (url.includes("apis.guru")) {
        return makeSuccess({ url, headers: { "content-type": "application/json" }, body: registryBody });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    // Direct hit returns pass, not partial from registry
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ path: "/openapi.json" });
  });

  it("returns fail when APIs.guru registry has no entry for the domain", async () => {
    mockHttpGet.mockResolvedValue(make404());

    const result = await checkOpenApi("https://unknown-domain.example");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });
});

describe("checkOpenApi under request-budget exhaustion", () => {
  it("reports error (not fail) when probes were denied and nothing was found", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false as const,
      error: { kind: "request_budget_exhausted" as const, message: "Scan request budget exhausted", url: "https://example.com/openapi.json" },
    });
    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("error");
    expect(result.detected).toBe(false);
  });
});

it("ignores a site-wide gate that exempts the well-known directory", async () => {
  mockHttpGet.mockImplementation(async url => new URL(url).pathname.startsWith("/.well-known/") ? make404() : make401());
  expect(await checkOpenApi("https://example.com")).toMatchObject({ detected: false, check: { status: "error" } });
});
