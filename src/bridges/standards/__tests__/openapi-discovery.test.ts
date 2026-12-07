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
    ["a plain link to a .yml file", '<a href="/static/openapi.yml">API contract</a>', "/static/openapi.yml"],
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

  // Responses are reduced as they settle, so settlement order must not change the outcome.
  const settleLater = <T>(value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), 20));

  it("keeps the earliest spec path's document when a later path settles first", async () => {
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/openapi.json")) return settleLater(makeSuccess({ url, body: makeOpenApiJson("3.1.0", { "/a": {} }) }));
      if (url.endsWith("/swagger.json")) return makeSuccess({ url, body: makeSwaggerJson() });
      return make404();
    });
    expect((await checkOpenApi("https://example.com")).check.data).toMatchObject({ path: "/openapi.json", endpointCount: 1 });
  });

  it("takes doc-page candidates in path order when an earlier page settles last", async () => {
    const page = (url: string, refs: string[]) => makeSuccess({ url, headers: { "content-type": "text/html" },
      body: refs.map(ref => `<redoc spec-url="${ref}"></redoc>`).join("") });
    mockHttpGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/swagger-ui.html")) return settleLater(page(url, ["/z/openapi.json"]));
      if (url.endsWith("/docs")) return page(url, ["/a/openapi.json", "/b/openapi.json", "/c/openapi.json"]);
      return make404();
    });
    await checkOpenApi("https://example.com", undefined, [], false);
    const candidates = mockHttpGet.mock.calls.map(([url]) => new URL(url).pathname).filter(path => /^\/[a-z]\/openapi\.json$/.test(path));
    expect(candidates).toEqual(["/z/openapi.json", "/a/openapi.json", "/b/openapi.json"]);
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

  it("parses no catalog that opens more than 250,000 objects and arrays, and reports discovery incomplete", async () => {
    const body = `{"linkset":[{"anchor":"${origin}","service-desc":[{"href":"/published/spec"}]}],"x":[${"{},".repeat(250_000)}{}]}`;
    mockHttpGet.mockImplementation(async url => url === catalogUrl ? { ...catalog({}), body } : make404());
    const parse = vi.spyOn(JSON, "parse");
    try {
      // The catalog may name a spec, and none of its links was read.
      expect((await checkOpenApi(origin)).check).toMatchObject({ status: "error", data: { measured: false } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
      expect(mockHttpGet.mock.calls.some(([url]) => url.endsWith("/published/spec"))).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });

  it("only consumes a JSON Linkset representation", async () => {
    const invalid = catalog(targets([{ href: "/should-not-run" }]));
    invalid.headers["content-type"] = "text/html";
    mockHttpGet.mockImplementation(async url => url === catalogUrl ? invalid : make404());
    expect((await checkOpenApi(origin)).detected).toBe(false);
    expect(mockHttpGet.mock.calls.some(([url]) => url.endsWith("/should-not-run"))).toBe(false);
  });
});

describe("OpenAPI discovery across redirects", () => {
  const origin = "https://example.com";
  const html = (body: string, url: string, from: string): HttpSuccess =>
    makeSuccess({ url, redirects: [from], headers: { "content-type": "text/html" }, body });

  beforeEach(() => { mockHttpGet.mockReset(); });

  function serve(routes: Record<string, () => HttpSuccess | HttpFailure>) {
    mockHttpGet.mockImplementation(async url => routes[url]?.() ?? make404());
  }
  const spec = (url: string) => () => makeSuccess({ url, body: makeOpenApiJson() });
  const requested = () => mockHttpGet.mock.calls.map(([url]) => url);

  it("resolves a relative spec-url against the final URL of a redirected docs page", async () => {
    serve({
      [origin + "/docs"]: () => html(`<redoc spec-url="openapi.json"></redoc>`, origin + "/docs/", origin + "/docs"),
      [origin + "/docs/openapi.json"]: spec(origin + "/docs/openapi.json"),
    });
    const result = await checkOpenApi(origin);
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ path: "/docs/openapi.json" });
  });

  it("resolves a relative Swagger script against the final URL of a redirected docs page", async () => {
    serve({
      [origin + "/docs"]: () => html(`<script src="swagger-init.js"></script>`, origin + "/docs/", origin + "/docs"),
      [origin + "/docs/swagger-init.js"]: () => makeSuccess({ url: origin + "/docs/swagger-init.js", body: `SwaggerUIBundle({ url: "./v1/spec.json" })` }),
      [origin + "/docs/v1/spec.json"]: spec(origin + "/docs/v1/spec.json"),
    });
    const result = await checkOpenApi(origin);
    expect(requested()).toContain(origin + "/docs/swagger-init.js");
    expect(result.check.data).toMatchObject({ path: "/docs/v1/spec.json" });
  });

  it("resolves spec URLs in a redirected Swagger script against its final URL", async () => {
    serve({
      [origin + "/docs"]: () => makeSuccess({ url: origin + "/docs", headers: { "content-type": "text/html" }, body: `<script src="/swagger-init.js"></script>` }),
      [origin + "/swagger-init.js"]: () => makeSuccess({ url: origin + "/static/swagger-init.js", redirects: [origin + "/swagger-init.js"], body: `SwaggerUIBundle({ url: "spec.json" })` }),
      [origin + "/static/spec.json"]: spec(origin + "/static/spec.json"),
    });
    expect((await checkOpenApi(origin)).check.data).toMatchObject({ path: "/static/spec.json" });
  });

  it.each([
    ["a relative", `<redoc spec-url="openapi.json"></redoc>`, "https://www.example.com/docs/openapi.json"],
    ["an absolute canonical", `<redoc spec-url="https://www.example.com/specs/openapi.json"></redoc>`, "https://www.example.com/specs/openapi.json"],
  ])("probes %s spec-url on a docs page redirected to the www twin", async (_, body, specUrl) => {
    serve({
      [origin + "/docs"]: () => html(body, "https://www.example.com/docs/", origin + "/docs"),
      [specUrl]: spec(specUrl),
    });
    const result = await checkOpenApi(origin);
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ path: new URL(specUrl).pathname });
  });

  const www = "https://www.example.com";
  const failed = (url: string, statusCode = 404): HttpFailure =>
    ({ ok: false, error: { kind: "http_error", statusCode, message: "HTTP " + statusCode, url } });
  const naming = (refs: string[]) => refs.map(ref => `<redoc spec-url="${ref}"></redoc>`).join("");
  const standard = ["/openapi.json", "/swagger.json", "/api-docs"];

  it.each([["/openapi.json", "a 404"], ["/redoc", "a 404"], ["/redoc", "a page"]])(
    "does not probe the standard path %s again on the www twin where its redirected probe read %s", async (path, read) => {
      serve({
        [origin + "/docs"]: () => html(naming([path]), www + "/docs/", origin + "/docs"),
        [origin + path]: () => read === "a page" ? html("<p>Reference</p>", www + path, origin + path) : failed(www + path),
      });
      expect((await checkOpenApi(origin)).check).toMatchObject({ status: "fail", data: { measured: true } });
      expect(requested()).not.toContain(www + path);
    });

  it.each([
    ["absolute", [...standard.map(path => www + path), origin + "/specs/real.json"], origin + "/specs/real.json"],
    ["relative", [...standard, "/specs/real.json"], www + "/specs/real.json"],
    ["fragment-bearing", [...standard.map(path => path + "#top"), "/specs/real.json"], www + "/specs/real.json"],
  ])("reaches a spec the landed homepage names after three %s references to the twin's standard paths", async (_, refs, specUrl) => {
    serve({
      // Only the homepage redirects, so no probe has read the twin's standard paths.
      [origin + "/"]: () => html(naming(refs), www + "/", origin + "/"),
      [specUrl]: spec(specUrl),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { path: "/specs/real.json" } });
  });

  it.each(["a docs page", "the sitemap"])("reaches a spec that %s names after three of the apex twin's standard paths", async source => {
    const specUrl = www + "/specs/real.json";
    const refs = [...standard.map(path => origin + path), specUrl];
    serve({
      ...(source === "a docs page" && { [www + "/docs"]: () => makeSuccess({ url: www + "/docs", headers: { "content-type": "text/html" }, body: naming(refs) }) }),
      [specUrl]: spec(specUrl),
    });
    const result = await checkOpenApi(www, undefined, source === "the sitemap" ? refs : []);
    expect(result.check).toMatchObject({ status: "pass", data: { path: "/specs/real.json" } });
  });

  it("reaches a spec a Swagger script names after three of the twin's standard paths", async () => {
    serve({
      [origin + "/"]: () => html(`<script src="/swagger-init.js"></script>`, www + "/", origin + "/"),
      [www + "/swagger-init.js"]: () => makeSuccess({ url: www + "/swagger-init.js",
        body: [...standard, "/v1/spec.json"].map(path => `SwaggerUIBundle({ url: "${path}" })`).join("\n") }),
      [www + "/v1/spec.json"]: spec(www + "/v1/spec.json"),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { path: "/v1/spec.json" } });
  });

  it("does not probe a standard path again when the sitemap names it on the scan origin", async () => {
    serve({});
    await checkOpenApi(origin, undefined, [origin + "/openapi.json", www + "/swagger.json"]);
    expect(requested().filter(url => url === origin + "/openapi.json")).toHaveLength(1);
    expect(requested()).toContain(www + "/swagger.json");
  });

  it("probes the twin's standard path that the landed homepage names when a slot is left", async () => {
    serve({
      [origin + "/"]: () => html(naming(["/openapi.json"]), www + "/", origin + "/"),
      [www + "/openapi.json"]: spec(www + "/openapi.json"),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { path: "/openapi.json" } });
  });

  it("spends no more than the three candidate slots when the twin's standard paths fill what is left", async () => {
    serve({ [origin + "/"]: () => html(naming(["/openapi.json", "/swagger.json", "/a/openapi.json", "/b/openapi.json"]), www + "/", origin + "/") });
    await checkOpenApi(origin);
    expect(requested().filter(url => new URL(url).origin === www)).toEqual([www + "/a/openapi.json", www + "/b/openapi.json", www + "/openapi.json"]);
  });

  it.each(["?v=1", "?"])("keeps a reference to the twin's standard path with the query %s in document order", async query => {
    serve({
      [origin + "/"]: () => html(naming(["/openapi.json" + query, "/specs/other.json"]), www + "/", origin + "/"),
      [www + "/openapi.json" + query]: spec(www + "/openapi.json" + query),
      [www + "/specs/other.json"]: spec(www + "/specs/other.json"),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { path: "/openapi.json" } });
  });

  it("follows a Swagger script when the page's only spec reference is the twin's standard path", async () => {
    serve({
      [origin + "/"]: () => html(naming(["/openapi.json"]) + `<script src="/swagger-init.js"></script>`, www + "/", origin + "/"),
      [www + "/swagger-init.js"]: () => makeSuccess({ url: www + "/swagger-init.js", body: `SwaggerUIBundle({ url: "/v1/spec.json" })` }),
      [www + "/v1/spec.json"]: spec(www + "/v1/spec.json"),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { path: "/v1/spec.json" } });
  });

  it.each([origin, "https://www.example.com"])("inspects a spec at %s that a documentation path redirected to when a docs page names it", async host => {
    const specUrl = host + "/specs/openapi.json";
    serve({
      // The documentation probe reads this body as a page, never as a contract.
      [origin + "/redoc"]: () => makeSuccess({ url: specUrl, redirects: [origin + "/redoc"], body: makeOpenApiJson() }),
      [origin + "/docs"]: () => makeSuccess({ url: origin + "/docs", headers: { "content-type": "text/html" }, body: `<redoc spec-url="${specUrl}"></redoc>` }),
      [specUrl]: spec(specUrl),
    });
    const result = await checkOpenApi(origin);
    expect(result.check.status).toBe("pass");
    expect(result.check.data).toMatchObject({ path: "/specs/openapi.json" });
  });

  it("inspects a spec that a documentation path redirected to when the API catalog names it", async () => {
    const specUrl = origin + "/specs/openapi.json";
    const catalogUrl = origin + "/.well-known/api-catalog";
    serve({
      [origin + "/redoc"]: () => makeSuccess({ url: specUrl, redirects: [origin + "/redoc"], body: makeOpenApiJson() }),
      [catalogUrl]: () => makeSuccess({ url: catalogUrl, headers: { "content-type": "application/linkset+json" },
        body: JSON.stringify({ linkset: [{ anchor: origin, "service-desc": [{ href: "/specs/openapi.json" }] }] }) }),
      [specUrl]: spec(specUrl),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { source: "api-catalog", path: "/specs/openapi.json" } });
  });

  it.each([
    ["/openapi.json", origin + "/specs/v1.json"],
    ["/openapi.json", origin + "/openapi.json?v=1"],
    ["/swagger.json", www + "/openapi.json"],
  ])("tries the failed redirect target of %s again when a docs page names it (%s)", async (path, specUrl) => {
    serve({
      [origin + path]: () => failed(specUrl, 503),
      [origin + "/docs"]: () => makeSuccess({ url: origin + "/docs", headers: { "content-type": "text/html" }, body: naming([specUrl]) }),
      [specUrl]: spec(specUrl),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "pass", data: { path: new URL(specUrl).pathname } });
  });

  it("ignores a failed probe whose reported URL cannot be parsed", async () => {
    serve({ [origin + "/openapi.json"]: () => failed("not a url") });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "fail", data: { measured: true } });
  });

  it("adds no candidates from a docs page redirected to an unrelated host", async () => {
    serve({
      [origin + "/docs"]: () => html(`<redoc spec-url="spec/a.json"></redoc><script>SwaggerUIBundle({ url: "https://docs.other.example/spec.json" })</script>`,
        "https://docs.other.example/docs/", origin + "/docs"),
    });
    expect((await checkOpenApi(origin)).check.status).toBe("fail");
    expect(requested()).not.toContain(origin + "/spec/a.json");
    expect(requested()).not.toContain(origin + "/docs/spec/a.json");
    expect(requested().some(url => url.includes("other.example"))).toBe(false);
  });

  it("still probes an absolute scan-origin spec link found on an off-site docs page", async () => {
    serve({
      [origin + "/docs"]: () => html(`<redoc spec-url="${origin}/abs/openapi.json"></redoc>`, "https://docs.other.example/docs/", origin + "/docs"),
    });
    await checkOpenApi(origin);
    expect(requested()).toContain(origin + "/abs/openapi.json");
  });

  it("probes a sitemap candidate on the www twin but not on another host", async () => {
    const specUrl = "https://www.example.com/api/v1/openapi.json";
    serve({ [specUrl]: spec(specUrl) });
    const result = await checkOpenApi(origin, undefined, ["https://api.other.example/openapi.json", "http://example.com/api/spec.json", specUrl]);
    expect(result.check.data).toMatchObject({ path: "/api/v1/openapi.json" });
    expect(requested().some(url => url.includes("other.example") || url.startsWith("http:"))).toBe(false);
  });

  // The HTTP client reports the unfollowed 3xx when a direct-only request is redirected.
  const redirected = (url: string): HttpFailure =>
    ({ ok: false, error: { kind: "http_error", statusCode: 302, message: "Too many redirects (max 0)", url } });

  it("treats a redirected API catalog as a measured miss", async () => {
    const catalogUrl = origin + "/.well-known/api-catalog";
    serve({ [catalogUrl]: () => redirected(catalogUrl) });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "fail", data: { measured: true } });
  });

  it("treats a redirected API catalog target as a measured miss", async () => {
    const catalogUrl = origin + "/.well-known/api-catalog";
    serve({
      [catalogUrl]: () => makeSuccess({ url: catalogUrl, headers: { "content-type": "application/linkset+json" },
        body: JSON.stringify({ linkset: [{ anchor: origin, "service-desc": [{ href: "/published/spec" }] }] }) }),
      [origin + "/published/spec"]: () => redirected(origin + "/published/spec"),
    });
    expect((await checkOpenApi(origin)).check).toMatchObject({ status: "fail", data: { measured: true } });
    expect(requested()).toContain(origin + "/published/spec");
  });
});
