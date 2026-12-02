import { describe, it, expect, vi, beforeEach } from "vitest";
import { httpGet } from "../../../utils/http-client.js";
import { checkOpenApi } from "../openapi.js";
import { makeSuccess, make404, makeOpenApiJson, makeSwaggerJson, makeYamlBody } from "./openapi-fixtures.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
const mockHttpGet = vi.mocked(httpGet);

describe("OpenAPI document inspection", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  it.each([null, {}, "latest", "2.0"])("rejects invalid OpenAPI version %j", async (openapi) => {
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: JSON.stringify({ openapi }) })).mockResolvedValue(make404());
    expect((await checkOpenApi("https://example.com")).detected).toBe(false);
  });

  it("returns Check with correct id and label", async () => {
    // All 9 paths return 404
    mockHttpGet.mockResolvedValue(make404());

    const result = await checkOpenApi("https://example.com");
    expect(result.check.id).toBe("openapi_spec");
    expect(result.check.label).toBe("OpenAPI Spec");
  });

  it('returns pass with version and endpoint count for valid JSON OpenAPI 3.x spec', async () => {
    const paths = { "/users": {}, "/items": {}, "/orders": {}, "/products": {}, "/health": {} };
    const body = makeOpenApiJson("3.1.0", paths);

    // First path succeeds, rest 404
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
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
    expect(result.check.detail).toBe("OpenAPI 3.1.0 found with 5 endpoints");
    expect(result.check.data).toEqual({
      version: "3.1.0",
      specType: "openapi",
      endpointCount: 5,
      path: "/openapi.json",
      documentUrl: "https://example.com/openapi.json",
    });
    expect(result.detected).toBe(true);
  });

  it("records the final document identity after a redirect and omits private URL components", async () => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      url: "https://user:password@docs.example.net:8443/spec/v1.json?revision=private#fragment",
      redirects: ["https://example.com/openapi.json"],
      body: makeOpenApiJson(),
    }));
    const { check } = await checkOpenApi("https://example.com");
    expect(check.data).toMatchObject({
      path: "/openapi.json", documentUrl: "https://docs.example.net:8443/spec/v1.json", documentHasQuery: true,
    });
    expect(JSON.stringify(check)).not.toMatch(/user:password|revision|private|fragment/);
  });

  it('returns pass with specType "swagger" for valid Swagger 2.0 JSON spec', async () => {
    const paths = { "/users": {}, "/items": {} };
    const body = makeSwaggerJson("2.0", paths);

    mockHttpGet.mockImplementation(async (url: string) => {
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
    expect(result.check.data).toMatchObject({
      specType: "swagger",
      version: "2.0",
      endpointCount: 2,
    });
    expect(result.detected).toBe(true);
  });

  it("returns a parsed YAML spec with the same evidence as a JSON spec", async () => {
    const body = makeYamlBody("3.0.2");

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/yaml" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.parsedSpec).toMatchObject({ paths: { "/users": { get: { summary: "List users" } } } });
    expect(result.check.detail).toContain("3.0.2");
    expect(result.check.data).toMatchObject({
      version: "3.0.2",
      specType: "openapi",
      path: "/api-docs",
    });
    expect(result.detected).toBe(true);
  });

  it("reads unquoted Swagger 2.0 with wildcard media types in a large ordinary YAML document", async () => {
    const body = "swagger: 2.0\npaths: {}\nproduces: ['*/*']\nx-values: [" + Array(100_001).fill("1").join(",") + "]";
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "application/yaml" }, body }));
    expect(await checkOpenApi("https://example.com")).toMatchObject({ detected: true, parsedSpec: { swagger: "2.0" } });
  });

  it.each([["3.1.0garbage", "fail"], ["3.1.0-beta", "error"]])(
    "recognizes only complete version tokens in a YAML limit diagnostic (%s)", async (version, expected) => {
      const body = `openapi: ${version}\npaths: {}\nx-title: &title Docs\nx-labels: [${Array(65).fill("*title").join(", ")}]`;
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ headers: { "content-type": "text/yaml" }, body }));
      expect((await checkOpenApi("https://example.com")).check.status).toBe(expected);
    },
  );

  it("accepts ordinary reusable YAML definitions through anchors and aliases", async () => {
    const body = "openapi: 3.1.0\npaths:\n  /users: &list { get: { operationId: list } }\n  /members: *list";
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.parsedSpec).toMatchObject({ paths: { "/members": { get: { operationId: "list" } } } });
  });

  it("leaves a spec unmeasured when a few aliases expand it beyond its size", async () => {
    const values = Array(20_000).fill("1").join(", ");
    const body = `openapi: 3.1.0\npaths: {}\nx-values: &values [${values}]\nx-copy: [*values, *values, *values, *values]`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result).toMatchObject({ detected: false, parsedSpec: null, check: {
      status: "error", detail: "OpenAPI spec candidate found but too large or too deeply nested to inspect",
      data: { measured: false },
    } });
  });

  it("accepts a large spec with one alias when the expansion stays within its size", async () => {
    const paths = Array.from({ length: 12_000 }, (_, i) =>
      `  /r${i}:\n    get: {operationId: g${i}, responses: {'200': {description: ok, content: {application/json: {schema: ${i ? "{type: string}" : "*id"}}}}}}`);
    const body = `openapi: 3.0.3\nx-id: &id {type: string}\npaths:\n${paths.join("\n")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result.check).toMatchObject({ status: "pass", data: { endpointCount: 12_000 } });
  });

  it("stops a billion-laughs document that claims to be a spec without inspecting it", async () => {
    const levels = Array.from({ length: 30 }, (_, i) => `x-l${i + 1}: &l${i + 1} [*l${i}, *l${i}]`);
    const body = `openapi: 3.1.0\npaths: {}\nx-l0: &l0 [lol]\n${levels.join("\n")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result).toMatchObject({ detected: false, parsedSpec: null, check: { status: "error", data: { measured: false } } });
  });

  it.each([
    ["an expanded tree", "paths: {}\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
    ["excessive aliases", "paths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]"],
    ["an invalid version", "openapi: latest\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
    ["an invalid version beside a Swagger claim", "openapi: latest\nswagger: '2.0'\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
    ["paths that are not a mapping", "openapi: 3.0.0\npaths: [1]\nx-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]"],
  ])("reports no spec for oversized non-spec YAML with %s", async (_label, body) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    const { check } = await checkOpenApi("https://example.com");
    expect(check).toMatchObject({ status: "fail", detail: "No OpenAPI spec found", data: { measured: true } });
  });

  it.each([
    ["cyclic alias", "openapi: 3.1.0\npaths: &paths { /users: *paths }", "fail"],
    ["excessive aliases", "openapi: 3.1.0\npaths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]", "error"],
    ["excessive depth", "swagger: '2.0'\npaths: {}\nx-deep: " + "[".repeat(110) + "]".repeat(110), "error"],
    ["excessive aliases in unquoted Swagger 2", "swagger: 2\npaths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]", "error"],
  ])("separates a malformed spec from one too large to inspect: %s", async (_label, body, status) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    expect((await checkOpenApi("https://example.com")).check.status).toBe(status);
  });

  it("judges a cycle the same whether it comes before or after a large expansion", async () => {
    const cycle = "x-cycle: &cycle [*cycle]";
    const large = "x-values: &values [" + Array(20_000).fill("1").join(", ") + "]\nx-copy: [*values, *values, *values, *values]";
    const statuses = [];
    for (const rest of [`${cycle}\n${large}`, `${large}\n${cycle}`]) {
      mockHttpGet.mockReset();
      mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
        headers: { "content-type": "application/yaml" }, body: `openapi: 3.1.0\npaths: {}\n${rest}`,
      }));
      statuses.push((await checkOpenApi("https://example.com")).check.status);
    }
    expect(statuses).toEqual(["fail", "fail"]);
  });

  it("leaves a spec unmeasured when an alias nests a deep subtree inside another beyond the depth bound", async () => {
    const nest = (inner: string) => "{a: ".repeat(60) + inner + "}".repeat(60);
    const body = `openapi: 3.1.0\npaths: {}\nx-deep: &deep ${nest("1")}\nx-host: ${nest("*deep")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "error", data: { measured: false } });
  });

  it("leaves a spec unmeasured when its aliases chain deep subtrees into one path thousands of objects long", async () => {
    // Integer keys enumerate first, so the walk enters the last anchor, which reaches every earlier one.
    const nest = (inner: string) => "{a: ".repeat(98) + inner + "}".repeat(98);
    const anchors = Array.from({ length: 64 }, (_, i) => `${63 - i}: &a${i + 1} ${nest(`*a${i}`)}`);
    const body = `openapi: 3.1.0\npaths: {}\n64: &a0 ${nest("1")}\n${anchors.join("\n")}`;
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" }, body,
    }));
    expect((await checkOpenApi("https://example.com")).check).toMatchObject({ status: "error", data: { measured: false } });
  });

  it("prefers a readable spec at a later path over one too large to inspect", async () => {
    const values = Array(20_000).fill("1").join(", ");
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.yaml")) return makeSuccess({ url, headers: { "content-type": "application/yaml" },
        body: `openapi: 3.1.0\npaths: {}\nx-values: &values [${values}]\nx-copy: [*values, *values, *values, *values]` });
      if (url.endsWith("/api/v1/openapi.json")) return makeSuccess({ url, body: makeOpenApiJson() });
      return make404();
    });
    const { check } = await checkOpenApi("https://example.com");
    expect(check).toMatchObject({ status: "pass", data: { path: "/api/v1/openapi.json" } });
  });

  it.each([
    ["malformed document", "paths: [unterminated"],
    ["wrong paths shape", "paths: []"],
    ["custom tag", "paths: !custom {}"],
    ["cyclic alias", "paths: &paths { /users: *paths }"],
    ["excessive aliases", "paths: {}\nx-item: &entry 1\nx-list: [" + Array(65).fill("*entry").join(", ") + "]"],
    ["multiple documents", "paths: {}\n---\nopenapi: 3.0.0"],
    ["excessive depth", "paths: {}\nx-deep: " + "[".repeat(110) + "]".repeat(110)],
  ])("does not pass YAML with %s", async (_label, payload) => {
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({
      headers: { "content-type": "application/yaml" },
      body: "openapi: 3.1.0\n" + payload,
    }));
    const result = await checkOpenApi("https://example.com");
    expect(result.detected).toBe(false);
    expect(result.parsedSpec).toBeNull();
  });

  it("rejects HTML response at /swagger (Content-Type text/html) -- returns fail", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html; charset=utf-8" },
          body: "<!DOCTYPE html><html><body>Swagger UI</body></html>",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("rejects JSON response without openapi/swagger key -- returns fail", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "some api", version: "1.0" }),
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it('returns fail with "No OpenAPI spec found" when all paths return 404', async () => {
    mockHttpGet.mockResolvedValue(make404());

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.check.detail).toBe("No OpenAPI spec found");
    expect(result.detected).toBe(false);
  });

  it("returns pass when first path is 404 but second path has valid spec", async () => {
    const body = makeOpenApiJson("3.0.1", { "/api/v1/data": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      // /swagger.json (second path) has the valid spec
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
    expect(result.check.data).toMatchObject({
      version: "3.0.1",
      endpointCount: 1,
      path: "/swagger.json",
    });
  });

  it("counts endpoints from paths object keys", async () => {
    const paths = {
      "/a": {}, "/b": {}, "/c": {}, "/d": {}, "/e": {},
      "/f": {}, "/g": {}, "/h": {}, "/i": {}, "/j": {},
    };
    const body = makeOpenApiJson("3.0.0", paths);

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.data).toMatchObject({ endpointCount: 10 });
  });

  it("tries JSON.parse fallback for unknown Content-Type with JSON body", async () => {
    const body = makeOpenApiJson("3.0.3", { "/test": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/v3/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      version: "3.0.3",
      specType: "openapi",
    });
    expect(result.detected).toBe(true);
  });

  it("probes exactly 24 paths then falls through to the API catalog and registry", async () => {
    mockHttpGet.mockResolvedValue(make404());

    await checkOpenApi("https://example.com");

    // 17 spec paths + 7 doc UI paths + 1 catalog + 1 registry lookup = 26
    expect(mockHttpGet).toHaveBeenCalledTimes(26);
  });

  it("fires all 24 path probes in parallel, then checks the API catalog and registry", async () => {
    const callOrder: string[] = [];
    let resolveCount = 0;

    mockHttpGet.mockImplementation(async (url: string) => {
      callOrder.push(url);
      resolveCount++;
      return make404();
    });

    await checkOpenApi("https://example.com");

    // 24 parallel probes followed by the API catalog and registry
    expect(callOrder).toHaveLength(26);
    expect(resolveCount).toBe(26);
    expect(callOrder[24]).toContain("/.well-known/api-catalog");
    expect(callOrder[25]).toContain("apis.guru");
  });

  it("rejects application/xhtml+xml Content-Type as HTML", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/xhtml+xml" },
          body: "<html><body>API Docs</body></html>",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("handles application/vnd.oai.openapi+json Content-Type", async () => {
    const body = makeOpenApiJson("3.1.0", { "/items": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/vnd.oai.openapi+json" },
          body,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "openapi",
      version: "3.1.0",
    });
  });

  it("passes timeout option to httpGet", async () => {
    mockHttpGet.mockResolvedValue(make404());

    await checkOpenApi("https://example.com", 5000);

    // Verify timeout was passed
    for (const call of mockHttpGet.mock.calls) {
      expect(call[1]).toMatchObject({ timeout: 5000 });
    }
  });

  it("returns pass for Swagger 2.0 YAML spec", async () => {
    const yamlBody = `swagger: "2.0"
info:
  title: Test
paths:
  /users:
    get:
      summary: List`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/yaml" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "swagger",
      version: "2.0",
    });
    expect(result.detected).toBe(true);
  });

  it("returns fail for non-JSON non-YAML response body", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body: "This is not a spec",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("returns fail for JSON that starts with { but is not valid JSON", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body: "{ invalid json :::",
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("handles empty paths object in JSON spec", async () => {
    const body = makeOpenApiJson("3.0.0", {});

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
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
    expect(result.check.data).toMatchObject({ endpointCount: 0 });
  });

  it("returns correct endpointCount from YAML spec", async () => {
    const yamlBody = `openapi: "3.0.0"
info:
  title: Test
paths:
  /users:
    get:
      summary: List users
  /items:
    get:
      summary: List items
  /orders:
    post:
      summary: Create order`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/yaml" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ endpointCount: 3 });
  });

  it("handles application/vnd.oai.openapi Content-Type as YAML", async () => {
    const yamlBody = `openapi: "3.1.0"
info:
  title: Test
paths:
  /data:
    get:
      summary: Get data`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/vnd.oai.openapi" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "openapi",
      version: "3.1.0",
    });
    expect(result.detected).toBe(true);
  });

  it("uses first valid spec found in path order", async () => {
    const body = makeOpenApiJson("3.0.0", { "/test": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body,
        });
      }
      if (url.endsWith("/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: makeSwaggerJson("2.0", { "/alt": {} }),
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.data).toMatchObject({ path: "/openapi.json" });
  });

  it("handles application/x-yaml Content-Type as YAML", async () => {
    const yamlBody = `openapi: "3.0.1"
info:
  title: Test
paths:
  /health:
    get:
      summary: Health check`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/api-docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/x-yaml" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      specType: "openapi",
      version: "3.0.1",
    });
    expect(result.detected).toBe(true);
  });
});
