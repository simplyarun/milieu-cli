import { describe, it, expect, vi, beforeEach } from "vitest";
import type { HttpSuccess, HttpFailure } from "../../../core/types.js";
import { httpGet } from "../../../utils/http-client.js";
import { checkOpenApi } from "../openapi.js";
import { makeSuccess, make404, makeOpenApiJson, makeSwaggerJson } from "./openapi-fixtures.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
const mockHttpGet = vi.mocked(httpGet);

describe("OpenAPI spec URL extraction", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  function serve(pages: Record<string, string>) {
    mockHttpGet.mockImplementation(async url => {
      const path = new URL(url).pathname;
      if (path === "/docs") return makeSuccess({ url, headers: { "content-type": "text/html" }, body: pages["/docs"] });
      if (pages[path] !== undefined) return makeSuccess({ url, headers: { "content-type": "application/javascript" }, body: pages[path] });
      return make404();
    });
  }

  it.each([
    ["a Swagger UI configUrl", `SwaggerUIBundle({\n  dom_id: "#swagger-ui",\n  configUrl: "/v3/api-docs/swagger-config"\n})`, "/v3/api-docs/swagger-config"],
    ["an unquoted spec URL in a template literal", "const home = `https://example.com/guide`, spec = `https://example.com/reference/openapi.json`;", "/reference/openapi.json"],
    ["an initializer whose url follows a urls array", `SwaggerUIBundle({ urls: [{url: "/a/spec.json", name: "A"}], dom_id: "#x" })`, "/a/spec.json"],
  ])("follows %s", async (_, html, path) => {
    serve({ "/docs": html, [path]: makeOpenApiJson() });
    const result = await checkOpenApi("https://example.com");
    expect(result.check.data).toMatchObject({ path });
    // A scan that fails still matches, with no capture to resolve against the page.
    expect(mockHttpGet.mock.calls.some(([url]) => url.endsWith("/undefined"))).toBe(false);
  });

  it("follows a Swagger script whose src has attributes around it", async () => {
    serve({
      "/docs": `<script src="/app.js"></script><SCRIPT type="text/javascript" src='/assets/Swagger-Init.js' defer></SCRIPT>`,
      "/assets/Swagger-Init.js": `SwaggerUIBundle({ url: "/v9/spec.json" })`,
      "/v9/spec.json": makeOpenApiJson(),
    });
    const result = await checkOpenApi("https://example.com");
    expect(result.check.data).toMatchObject({ path: "/v9/spec.json" });
    expect(mockHttpGet.mock.calls.some(([url]) => url.endsWith("/app.js"))).toBe(false);
  });

});

describe("OpenAPI path discovery", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  // --- HTML Spec Extraction Tests ---

  it("extracts spec URL from Swagger UI HTML and returns pass", async () => {
    const swaggerHtml = `<!DOCTYPE html>
<html><head><title>Swagger UI</title></head>
<body>
<script>
SwaggerUIBundle({ url: "/v1/api-spec.json", dom_id: "#swagger-ui" })
</script>
</body></html>`;

    const specBody = makeOpenApiJson("3.1.0", { "/users": {}, "/items": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: swaggerHtml,
        });
      }
      if (url.endsWith("/v1/api-spec.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: specBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.detected).toBe(true);
    expect(result.check.data).toMatchObject({
      version: "3.1.0",
      endpointCount: 2,
      path: "/v1/api-spec.json",
    });
  });

  it("extracts spec URL from ReDoc HTML with spec-url attribute", async () => {
    const redocHtml = `<!DOCTYPE html>
<html><body>
<redoc spec-url="/api/v2/openapi.yaml"></redoc>
</body></html>`;

    const yamlBody = `openapi: "3.0.2"
info:
  title: Test
paths:
  /data:
    get:
      summary: Get data`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/redoc")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: redocHtml,
        });
      }
      if (url.endsWith("/api/v2/openapi.yaml")) {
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
    expect(result.detected).toBe(true);
    expect(result.check.data).toMatchObject({
      version: "3.0.2",
      path: "/api/v2/openapi.yaml",
    });
  });

  it("HTML with no extractable URL continues to Phase 4/5", async () => {
    const plainHtml = `<!DOCTYPE html>
<html><body><h1>API Documentation</h1><p>No spec here</p></body></html>`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: plainHtml,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("fail");
    expect(result.detected).toBe(false);
  });

  it("extracted URL matching already-probed path is skipped (no duplicate fetch)", async () => {
    // Swagger UI HTML that references /openapi.json (already in SPEC_PATHS)
    const swaggerHtml = `<!DOCTYPE html>
<script>SwaggerUIBundle({ url: "/openapi.json" })</script>`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: swaggerHtml,
        });
      }
      return make404();
    });

    await checkOpenApi("https://example.com");

    // 24 primary probes + catalog and registry lookups (no secondary fetch for /openapi.json)
    expect(mockHttpGet).toHaveBeenCalledTimes(26);
  });

  it("cross-origin extracted URL is rejected, not fetched", async () => {
    const swaggerHtml = `<!DOCTYPE html>
<script>SwaggerUIBundle({ url: "https://other-host.com/openapi.json" })</script>`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: swaggerHtml,
        });
      }
      return make404();
    });

    await checkOpenApi("https://example.com");

    // 24 primary probes + catalog and registry lookups (no secondary fetch for cross-origin URL)
    expect(mockHttpGet).toHaveBeenCalledTimes(26);
  });

  it("max 3 secondary fetches enforced", async () => {
    const swaggerHtml = `<!DOCTYPE html>
<script>
SwaggerUIBundle({ url: "/custom1/spec.json" })
swaggerUrl: "/custom2/spec.json"
"/custom3/openapi.json"
"/custom4/swagger.yaml"
"/custom5/openapi.yaml"
</script>`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: swaggerHtml,
        });
      }
      return make404();
    });

    await checkOpenApi("https://example.com");

    // 24 primary + 3 secondary (capped) + catalog and registry lookups
    expect(mockHttpGet).toHaveBeenCalledTimes(29);
  });

  // --- Path Expansion Tests ---

  it("finds a YAML spec served as plain text at /openapi.yaml", async () => {
    const yamlBody = `openapi: "3.0.0"
info:
  title: YAML Test
paths:
  /test:
    get:
      summary: Test`;

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.yaml")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/plain" },
          body: yamlBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({
      version: "3.0.0",
      path: "/openapi.yaml",
    });
    expect(result.detected).toBe(true);
  });

  it("fetches external swagger config script and extracts spec URL", async () => {
    // HTML references an external swagger-initializer.js (no inline spec URL)
    const swaggerHtml = `<!DOCTYPE html>
<html><body>
<script src="./swagger-ui-bundle.js"></script>
<script src="./swagger-initializer.js"></script>
</body></html>`;

    // The JS file contains the spec URL
    const initializerJs = `window.onload = function() {
  SwaggerUIBundle({ url: "/v2/custom-spec.json", dom_id: "#swagger-ui" })
}`;

    const specBody = makeOpenApiJson("3.0.0", { "/pets": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: swaggerHtml,
        });
      }
      if (url.endsWith("/swagger-initializer.js")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/javascript" },
          body: initializerJs,
        });
      }
      if (url.endsWith("/v2/custom-spec.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: specBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.detected).toBe(true);
    expect(result.check.data).toMatchObject({
      version: "3.0.0",
      path: "/v2/custom-spec.json",
    });
  });

  it("extracts full URL from external script (e.g. petstore pattern)", async () => {
    const swaggerHtml = `<!DOCTYPE html>
<html><body>
<script src="./swagger-initializer.js"></script>
</body></html>`;

    // Petstore-style: full URL in a variable
    const initializerJs = `const defaultUrl = "https://example.com/v2/swagger.json";
SwaggerUIBundle({ url: defaultUrl })`;

    const specBody = makeSwaggerJson("2.0", { "/pets": {}, "/users": {} });

    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/docs")) {
        return makeSuccess({
          url,
          headers: { "content-type": "text/html" },
          body: swaggerHtml,
        });
      }
      if (url.endsWith("/swagger-initializer.js")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/javascript" },
          body: initializerJs,
        });
      }
      if (url.endsWith("/v2/swagger.json")) {
        return makeSuccess({
          url,
          headers: { "content-type": "application/json" },
          body: specBody,
        });
      }
      return make404();
    });

    const result = await checkOpenApi("https://example.com");
    expect(result.check.status).toBe("pass");
    expect(result.detected).toBe(true);
    expect(result.check.data).toMatchObject({
      specType: "swagger",
      version: "2.0",
    });
  });

  it("sends correct Accept headers for spec vs doc UI paths", async () => {
    mockHttpGet.mockResolvedValue(make404());

    await checkOpenApi("https://example.com");

    const docUiPaths = ["/", "/swagger-ui.html", "/swagger-ui/", "/docs", "/redoc", "/api/docs", "/documentation"];

    for (const call of mockHttpGet.mock.calls) {
      const url = call[0] as string;
      const opts = call[1] as { headers?: Record<string, string> };

      // Skip the APIs.guru registry lookup — it uses application/json for metadata
      if (url.includes("apis.guru")) continue;

      const path = new URL(url).pathname;
      if (path === "/.well-known/api-catalog") {
        expect(opts.headers?.Accept).toBe("application/linkset+json");
      } else if (docUiPaths.includes(path)) {
        expect(opts.headers?.Accept).toBe("text/html, */*");
      } else {
        expect(opts.headers?.Accept).toBe("application/json, application/yaml, */*");
      }
    }
  });
});

describe("OpenAPI discovery from an API catalog", () => {
  const origin = "https://example.com";
  const catalogUrl = origin + "/.well-known/api-catalog";
  function catalog(body: unknown): HttpSuccess {
    return makeSuccess({
      url: catalogUrl,
      body: JSON.stringify(body),
      headers: { "content-type": 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"' },
    });
  }
  const targets = (links: unknown[]) => ({ linkset: [{ anchor: origin, "service-desc": links }] });

  beforeEach(() => { mockHttpGet.mockReset(); });

  it("validates same-origin service-desc links and reports the source without consulting the registry", async () => {
    const specUrl = origin + "/published/contract";
    mockHttpGet.mockImplementation(async url => {
      if (url === catalogUrl) return catalog(targets([
        { href: "/openapi.json" }, { href: specUrl + "#section" }, { href: specUrl },
      ]));
      if (url === specUrl) return makeSuccess({ url, body: makeOpenApiJson() });
      return make404();
    });
    const result = await checkOpenApi(origin);
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ source: "api-catalog", path: "/published/contract",
      catalogRoute: { source: catalogUrl, target: specUrl } });
    const calls = mockHttpGet.mock.calls.map(([url]) => url);
    expect(calls.filter(url => url === specUrl)).toHaveLength(1);
    expect(calls.filter(url => url === origin + "/openapi.json")).toHaveLength(1);
    expect(calls.some(url => url.includes("apis.guru"))).toBe(false);
    for (const [url, options] of mockHttpGet.mock.calls) {
      if (url === specUrl || url === catalogUrl) expect(options?.maxRedirects).toBe(0);
    }
  });

  it("withholds catalog route identity for a query-selected description", async () => {
    const href = "/published/contract?access=secret#section";
    mockHttpGet.mockImplementation(async url => {
      if (url === catalogUrl) return catalog(targets([{ href }]));
      if (url === origin + "/published/contract?access=secret") return makeSuccess({ url, body: makeOpenApiJson() });
      return make404();
    });
    const { check } = await checkOpenApi(origin);
    expect(check.data).toMatchObject({ source: "api-catalog", documentHasQuery: true });
    expect(check.data).not.toHaveProperty("catalogRoute");
    expect(JSON.stringify(check)).not.toContain("secret");
  });

  it("ignores off-origin, unsupported and malformed links and never follows nested catalogs", async () => {
    const context = {
      "api-catalog": [{ href: "/nested" }], item: [{ href: "/items" }],
      "service-desc": [
        null, { href: 42 }, { href: "" }, { href: "https://elsewhere.example/spec.json" },
        { href: "https://user@example.com/credentials" }, { href: "/xml", type: "application/xml" },
        { href: "blob:https://example.com/blob" }, { href: "/not-a-spec" },
      ],
    };
    mockHttpGet.mockImplementation(async url => {
      if (url === catalogUrl) return catalog({ linkset: [context] });
      if (url === origin + "/not-a-spec") return makeSuccess({ body: '{"name":"catalog entry"}' });
      return make404();
    });
    expect((await checkOpenApi(origin)).check.status).toBe("fail");
    const calls = mockHttpGet.mock.calls.map(([url]) => url);
    expect(calls).toContain(origin + "/not-a-spec");
    expect(calls.some(url => /nested|\/items|elsewhere|credentials|\/xml|blob:/.test(url))).toBe(false);
  });

  it("caps the number of candidate requests", async () => {
    const links = Array.from({ length: 8 }, (_, i) => ({ href: "/contract/" + i }));
    mockHttpGet.mockImplementation(async url => url === catalogUrl ? catalog(targets(links)) : make404());
    expect((await checkOpenApi(origin)).check.status).toBe("fail");
    expect(mockHttpGet.mock.calls.filter(([url]) => url.includes("/contract/"))).toHaveLength(3);
  });

  it.each(["catalog", "candidate"])("reports a skipped %s probe as an error", async stage => {
    const denied: HttpFailure = { ok: false, error: { kind: "request_budget_exhausted", message: "Budget exhausted", url: catalogUrl } };
    mockHttpGet.mockImplementation(async url => {
      if (url === catalogUrl) return stage === "catalog" ? denied : catalog(targets([{ href: "/published/spec" }]));
      if (url === origin + "/published/spec") return denied;
      return make404();
    });
    expect((await checkOpenApi(origin)).check.status).toBe("error");
  });

  it.each(["broken JSON", '{"linkset": {}}'])("ignores a malformed catalog and continues discovery", async body => {
    mockHttpGet.mockImplementation(async url =>
      url === catalogUrl ? { ...catalog({}), body } : make404(),
    );
    expect((await checkOpenApi(origin)).check.status).toBe("fail");
    expect(mockHttpGet.mock.calls.some(([url]) => url.includes("apis.guru"))).toBe(true);
  });

  it("only consumes a JSON Linkset representation", async () => {
    const invalid = catalog(targets([{ href: "/should-not-run" }]));
    invalid.headers["content-type"] = "text/html";
    mockHttpGet.mockImplementation(async url => url === catalogUrl ? invalid : make404());
    expect((await checkOpenApi(origin)).detected).toBe(false);
    expect(mockHttpGet.mock.calls.some(([url]) => url.endsWith("/should-not-run"))).toBe(false);
  });
});
