import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ScanContext, HttpResponse } from "../../../core/types.js";
import type { ParsedOpenApiSpec } from "../../schema/oas-types.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));

import { httpGet } from "../../../utils/http-client.js";
import { checkRateLimitHeaders as readRateLimits } from "../rate-limits.js";
import { SchemaWorkBudget, SchemaWorkLimit } from "../../schema/schema-sources.js";
import { checkAuthClarity } from "../auth-clarity.js";
import { checkAuthLegibility } from "../auth-legibility.js";
import { checkTosUrl, checkContactInfo, extractTosUrl, extractTosUrlFromHtml, securityTxtContact } from "../tos-contact.js";
import { checkVersioningSignal } from "../versioning.js";
import { checkAgentsJson } from "../agents-json.js";
import { selectProbe } from "../probe.js";

const mockHttpGet = vi.mocked(httpGet);

async function checkRateLimitHeaders(ctx: ScanContext) {
  const { check, headers } = await readRateLimits(ctx);
  return { ...check, headers };
}

function makeCtx(overrides?: Partial<ScanContext>): ScanContext {
  return { url: "https://example.com", domain: "example.com", baseUrl: "https://example.com", options: { timeout: 5000 }, shared: {}, ...overrides };
}

function withApiOperation(): ScanContext {
  return makeCtx({ shared: { openApiSpec: { paths: { "/api": { get: { security: [{ key: [] }] } } } } } });
}

function makeSuccess(body: string, headers: Record<string, string> = {}, status = 200, url = "https://example.com/api"): HttpResponse {
  return { ok: true, url, status, headers, body, redirects: [], durationMs: 50 };
}

function makeFailure(statusCode?: number): HttpResponse {
  return { ok: false, error: { kind: "http_error", message: `HTTP ${statusCode ?? 500}`, statusCode, url: "https://example.com/api" } };
}

/** A reachable non-2xx that carries a response (what a real 401/429 looks like). */
function makeErrorResponse(status: number, headers: Record<string, string> = {}, body = "", url = "https://example.com/api"): HttpResponse {
  const kind = status === 429 ? "bot_protected" : "http_error";
  return {
    ok: false,
    error: { kind, message: `HTTP ${status}`, statusCode: status, url },
    response: { status, headers, body },
  };
}

describe("checkRateLimitHeaders", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });
  it("returns pass when x-ratelimit-limit header present", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("", { "x-ratelimit-limit": "100" }));
    const ctx = withApiOperation();
    const result = await checkRateLimitHeaders(ctx);
    expect(result.id).toBe("context_rate_limit_headers");
    expect(result.status).toBe("pass");
  });
  it("returns partial when only retry-after found", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("", { "retry-after": "60" }));
    expect((await checkRateLimitHeaders(withApiOperation())).status).toBe("partial");
  });
  it("returns fail when no rate-limit headers", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("", {}));
    expect((await checkRateLimitHeaders(withApiOperation())).status).toBe("fail");
  });
  it("takes no API from a fallback body of more than 262,144 characters, and parses none of it", async () => {
    // With no documented GET the conventional path is probed, and only a JSON body or an auth challenge makes it an API.
    const headers = { "x-ratelimit-limit": "100", "content-type": "application/json" };
    const sized = (length: number) => `{"x":"${"a".repeat(length - 8)}"}`;
    mockHttpGet.mockResolvedValue(makeSuccess(sized(262_144), headers));
    expect((await checkRateLimitHeaders(makeCtx())).data).toMatchObject({ probeSource: "fallback", measurement: "measured" });
    // The bridge holds the parsed OpenAPI document while it reads this one.
    const body = sized(262_145);
    mockHttpGet.mockResolvedValue(makeSuccess(body, headers));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await checkRateLimitHeaders(makeCtx())).toMatchObject({ status: "error", headers: {}, data: { probeSource: "fallback", measurement: "unmeasured" } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
  it("returns response headers for the versioning check", async () => {
    const headers = { "x-ratelimit-limit": "100", "x-custom": "foo" };
    mockHttpGet.mockResolvedValue(makeSuccess("", headers));
    const ctx = withApiOperation();
    const result = await checkRateLimitHeaders(ctx);
    expect(result.headers).toEqual(headers);
  });
  it("reports missing observations when the probe receives no response", async () => {
    mockHttpGet.mockResolvedValue(makeFailure());
    const ctx = withApiOperation();
    const result = await checkRateLimitHeaders(ctx);
    expect(result.status).toBe("error");
    expect(result.headers).toEqual({});
  });
  it("detects rate-limit headers on a non-2xx response (e.g. 429)", async () => {
    // Many APIs send rate-limit headers on error responses too; httpGet must
    // not discard them just because the status was 429.
    mockHttpGet.mockResolvedValue(makeErrorResponse(429, { "x-ratelimit-limit": "100" }));
    const ctx = withApiOperation();
    const result = await checkRateLimitHeaders(ctx);
    expect(result.status).toBe("pass");
    expect(result.headers).toMatchObject({ "x-ratelimit-limit": "100" });
  });
  it("prefers the public GET and recognizes structured RateLimit headers", async () => {
    const ctx = makeCtx({ shared: { openApiSpec: { security: [{ bearer: [] }],
      paths: { "/private": { get: {} }, "/public": { get: { security: [{}] } } } } } });
    mockHttpGet.mockImplementation(async url => makeSuccess("{}", { ratelimit: "limit=10" }, 200, url));
    expect(await checkRateLimitHeaders(ctx)).toMatchObject({ status: "pass", data: { probeUrl: ctx.baseUrl + "/public", headerFound: "ratelimit" } });
  });

  it("records a network error as unmeasured", async () => {
    mockHttpGet.mockResolvedValue({ ok: false, error: { kind: "dns", message: "dns fail", url: "https://example.com/api" } });
    const result = await checkRateLimitHeaders(withApiOperation());
    expect(result.status).toBe("error");
  });
});

describe("OpenAPI-derived requests", () => {
  it.each([
    ["document", undefined, undefined, "/v1/me"],
    ["path", [{ url: "./path-api" }], undefined, "/contracts/path-api/me"],
    ["operation", [{ url: "/ignored" }], [{ url: "../{version}", variables: { version: { default: "v3" } } }], "/v3/me"],
  ] as const)("honors %s server precedence for both probes", async (_level, pathServers, operationServers, expectedPath) => {
    const ctx = makeCtx({ shared: {
      openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl: "https://example.com/contracts/acme.json" } },
      openApiSpec: { openapi: "3.0.3", servers: [{ url: "/v1" }], security: [{ bearer: [] }],
        paths: { "/me": { servers: pathServers, get: { servers: operationServers } } } },
    } });
    mockHttpGet.mockReset().mockImplementation(async url => makeErrorResponse(401, { "www-authenticate": "Bearer" }, "", url));
    const rate = await checkRateLimitHeaders(ctx);
    const auth = await checkAuthLegibility(ctx);
    const expected = ctx.baseUrl + expectedPath;
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([expected, expected]);
    expect(rate.data).toMatchObject({ probeSource: "operation", probeUrl: expected, responseUrl: expected, httpStatus: 401, measurement: "unmeasured" });
    expect(auth.data).toMatchObject({ probeSource: "protected_operation", probeUrl: expected, responseUrl: expected, measurement: "challenged" });
  });

  it("uses effective local parameters and skips unresolved or required GET inputs", async () => {
    const spec = { openapi: "3.0.3", components: {
      parameters: { Tenant: { in: "query", name: "tenant", required: true } },
      requestBodies: { Required: { required: true } },
    }, security: [{ key: [] }], paths: {
      "/not-a-get": { post: {} },
      "/unknown-path-item": { $ref: "external.json#/path", get: {} },
      "/unknown-param": { get: { parameters: [{ $ref: "external.json#/params/Uno" }] } },
      "/unknown-body": { get: { requestBody: { $ref: "#/components/requestBodies/Missing" } } },
      "/needs-body": { get: { requestBody: { $ref: "#/components/requestBodies/Required" } } },
      "/needs-tenant": { parameters: [{ $ref: "#/components/parameters/Tenant" }], get: {} },
      "/ok": { parameters: [{ $ref: "#/components/parameters/Tenant" }], get: { parameters: [{ in: "query", name: "tenant", required: false }] } },
    } };
    const ctx = makeCtx({ shared: { openApiSpec: spec } });
    mockHttpGet.mockReset().mockImplementation(async url => makeSuccess("{}", {}, 200, url));
    await checkRateLimitHeaders(ctx);
    await checkAuthLegibility(ctx);
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([ctx.baseUrl + "/ok", ctx.baseUrl + "/ok"]);
  });

  it("preserves path-level servers, inherited inputs and auth when Path Items are factored into local references", async () => {
    const secured = { get: { security: [{ key: [] }] }, servers: [{ url: "../v1" }] };
    const items = { Me: secured, Tenant: { ...secured, parameters: [{ in: "header", name: "X-Tenant", required: true }] } };
    const contract = { openapi: "3.1.0", components: { pathItems: items,
      securitySchemes: { key: { type: "apiKey", description: "Account key" } } } };
    for (const paths of [
      { "/tenant": items.Tenant, "/me": items.Me },
      { "/tenant": { $ref: "#/components/pathItems/Tenant" }, "/me": { $ref: "#/components/pathItems/Me" } },
    ]) {
      const ctx = makeCtx({ shared: { openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl: "https://example.com/contracts/spec.json" } }, openApiSpec: { ...contract, paths } } });
      mockHttpGet.mockReset().mockImplementation(async url => makeErrorResponse(401, { "www-authenticate": "Bearer" }, "", url));
      const rate = await checkRateLimitHeaders(ctx);
      const auth = await checkAuthLegibility(ctx);
      expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([ctx.baseUrl + "/v1/me", ctx.baseUrl + "/v1/me"]);
      expect(rate.data?.probeSource).toBe("operation");
      expect(auth.data?.probeSource).toBe("protected_operation");
      expect(checkAuthClarity(ctx.shared.openApiSpec as ParsedOpenApiSpec).status).toBe("pass");
    }
  });

  it("keeps auth application unknown when a referenced Path Item cannot be read", () => {
    const spec = { openapi: "3.1.0", components: { securitySchemes: { key: { type: "http", description: "Service token" } } },
      paths: { "/public": { get: { security: [{}] } }, "/private": { $ref: "elsewhere.json#/paths/~1private" } } };
    expect(checkAuthClarity(spec as ParsedOpenApiSpec)).toMatchObject({ status: "error", data: { schemesCount: 1, securityApplied: null } });
  });

  it.each(["/v2", "../api", "https://elsewhere.example/v2"])("keeps off-origin server %s on the labelled fallback", async (server) => {
    const ctx = makeCtx({ shared: {
      openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl: "https://other.example/contracts/v1.json" } },
      openApiSpec: { servers: [{ url: server }], paths: { "/me": { get: { security: [{ key: [] }] } } } },
    } });
    mockHttpGet.mockReset().mockResolvedValue(makeSuccess("{}", { "content-type": "application/json" }));
    const result = await checkRateLimitHeaders(ctx);
    expect(result.status).toBe("error");
    expect(result.data).toMatchObject({ probeSource: "fallback", probeUrl: "https://example.com/api", measurement: "unmeasured" });
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual(["https://example.com/api"]);
  });

  it.each([
    ["relative OpenAPI servers", { openapi: "3.0.3", servers: [{ url: "/v1" }] }],
    ["an absolute canonical OpenAPI server", { openapi: "3.0.3", servers: [{ url: "https://www.example.com/v1" }] }],
    ["a Swagger 2.0 contract without a host", { swagger: "2.0", basePath: "/v1" }],
  ] as const)("probes documented GETs on the canonical homepage origin for %s", async (_case, contract) => {
    const ctx = makeCtx({ shared: {
      pageUrl: "https://www.example.com/",
      openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl: "https://www.example.com/openapi.json" } },
      openApiSpec: { ...contract, paths: { "/items": { get: {} }, "/me": { get: { security: [{ key: [] }] } } } },
    } });
    mockHttpGet.mockReset().mockImplementation(async url => url.endsWith("/me")
      ? makeErrorResponse(401, { "www-authenticate": "Bearer" }, "", url) : makeSuccess("{}", { "x-ratelimit-limit": "100" }, 200, url));
    const rate = await checkRateLimitHeaders(ctx);
    const auth = await checkAuthLegibility(ctx);
    expect(rate).toMatchObject({ status: "pass", data: { probeSource: "operation", probeUrl: "https://www.example.com/v1/items" } });
    expect(auth.data).toMatchObject({ probeSource: "protected_operation", probeUrl: "https://www.example.com/v1/me", measurement: "challenged" });
  });

  const canonicalCtx = (openApiSpec: Record<string, unknown>) => makeCtx({ shared: {
    pageUrl: "https://www.example.com/",
    openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl: "https://www.example.com/openapi.json" } },
    openApiSpec,
  } });

  it("probes operation- and path-level servers on the canonical homepage origin", async () => {
    const ctx = canonicalCtx({ openapi: "3.0.3", paths: {
      "/items": { get: { servers: [{ url: "/v1" }] } },
      "/me": { servers: [{ url: "https://www.example.com/v1" }], get: { security: [{ key: [] }] } },
    } });
    mockHttpGet.mockReset().mockImplementation(async url => url.endsWith("/me")
      ? makeErrorResponse(401, { "www-authenticate": "Bearer" }, "", url) : makeSuccess("{}", { "x-ratelimit-limit": "100" }, 200, url));
    expect((await checkRateLimitHeaders(ctx)).data).toMatchObject({ probeSource: "operation", probeUrl: "https://www.example.com/v1/items" });
    expect((await checkAuthLegibility(ctx)).data).toMatchObject({ probeSource: "protected_operation", probeUrl: "https://www.example.com/v1/me" });
  });

  it.each([
    ["an absolute OpenAPI server", { openapi: "3.0.3", servers: [{ url: "https://example.com/v1" }], paths: { "/items": { get: {} } } }],
    ["an operation-level server", { openapi: "3.0.3", paths: { "/items": { get: { servers: [{ url: "https://example.com/v1" }] } } } }],
    ["a Swagger 2.0 host", { swagger: "2.0", host: "example.com", basePath: "/v1", paths: { "/items": { get: {} } } }],
  ])("still probes the typed origin when %s names it in a contract served on the canonical origin", async (_case, contract) => {
    mockHttpGet.mockReset().mockImplementation(async url => makeSuccess("{}", {}, 200, url));
    expect((await checkRateLimitHeaders(canonicalCtx(contract))).data).toMatchObject({ probeSource: "operation", probeUrl: "https://example.com/v1/items" });
  });

  it("prefers a server on the canonical origin to an earlier one on the typed origin", async () => {
    const ctx = canonicalCtx({ openapi: "3.0.3", servers: [{ url: "https://example.com/v1" }, { url: "https://www.example.com/v2" }], paths: { "/items": { get: {} } } });
    mockHttpGet.mockReset().mockImplementation(async url => makeSuccess("{}", {}, 200, url));
    expect((await checkRateLimitHeaders(ctx)).data).toMatchObject({ probeSource: "operation", probeUrl: "https://www.example.com/v2/items" });
  });

  it.each([
    ["a canonical homepage with the contract served elsewhere", "https://www.example.com/", "https://other.example/openapi.json", "https://www.example.com/api"],
    ["a homepage redirected to another site", "https://other.example/", "https://other.example/openapi.json", "https://example.com/api"],
  ])("keeps documented GETs off %s", async (_case, pageUrl, documentUrl, fallback) => {
    const ctx = makeCtx({ shared: {
      pageUrl,
      openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl } },
      openApiSpec: { openapi: "3.0.3", paths: { "/items": { get: {} } } },
    } });
    mockHttpGet.mockReset().mockImplementation(async url => makeSuccess("{}", {}, 200, url));
    expect((await checkRateLimitHeaders(ctx)).data).toMatchObject({ probeSource: "fallback", probeUrl: fallback });
  });

  it.each([
    ["a canonical server in a contract served elsewhere", "https://other.example/openapi.json", "https://www.example.com/v1", "fallback", "https://www.example.com/api"],
    ["a relative server in a contract served on the typed origin", "https://example.com/openapi.json", "/v1", "operation", "https://example.com/v1/items"],
    ["a relative server in a contract whose document URL is unknown", undefined, "/v1", "operation", "https://example.com/v1/items"],
  ] as const)("builds documented GETs on the typed origin for %s", async (_case, documentUrl, server, probeSource, probeUrl) => {
    const ctx = makeCtx({ shared: {
      pageUrl: "https://www.example.com/",
      openApiCheck: { id: "openapi_spec", label: "OpenAPI Spec", status: "pass", data: { documentUrl } },
      openApiSpec: { openapi: "3.0.3", servers: [{ url: server }], paths: { "/items": { get: {} } } },
    } });
    mockHttpGet.mockReset().mockImplementation(async url => makeSuccess("{}", {}, 200, url));
    expect((await checkRateLimitHeaders(ctx)).data).toMatchObject({ probeSource, probeUrl });
  });

  it.each([
    [undefined, "https://example.com/api"],
    ["https://www.example.com/en/", "https://www.example.com/api"],
    ["https://other.example/", "https://example.com/api"],
  ])("builds the conventional fallback on the same-site homepage origin (page %s)", async (pageUrl, expected) => {
    mockHttpGet.mockReset().mockImplementation(async url => makeSuccess("{}", { "content-type": "application/json" }, 200, url));
    const result = await checkRateLimitHeaders(makeCtx({ shared: { pageUrl } }));
    expect(result.data).toMatchObject({ probeSource: "fallback", probeUrl: expected });
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([expected]);
  });

  it.each([
    ["redirect", "https://other.example/sign-in", 200, "application/json"],
    ["query", "https://example.com/api?ticket=private", 200, "application/json"],
    ["credentials", "https://user:secret@example.com/api", 200, "application/json"],
    ["login", "https://example.com/api", 200, "text/html"],
    ["not found", "https://example.com/api", 404, "application/json"],
    ["upstream unavailable", "https://example.com/api", 503, "application/json"],
  ] as const)("withholds rate and version headers for a %s response on a declared GET", async (_case, url, status, contentType) => {
    const headers = { "content-type": contentType, "x-ratelimit-limit": "100", "x-api-version": "4" };
    const response = status === 200 ? makeSuccess("{}", headers, status, url) : makeErrorResponse(status, headers, "{}", url);
    mockHttpGet.mockReset().mockResolvedValue(response);
    const ctx = withApiOperation();
    const check = await checkRateLimitHeaders(ctx);
    expect(check.status).toBe("error");
    expect(check.data).toMatchObject({ probeSource: "operation", httpStatus: status, measurement: "unmeasured", headerFound: null });
    expect(check.headers).toEqual({});
    expect(JSON.stringify(check)).not.toMatch(/ticket|secret|private/);
    expect((await checkAuthLegibility(ctx)).data?.measurement).toBe("unmeasured");
  });

  it("does not grade partial responses or propagate their headers as version evidence", async () => {
    const url = "https://example.com/api";
    const headers = { "content-type": "application/json", "x-ratelimit-limit": "50", "x-api-version": "2" };
    const success = { ok: true as const, url, status: 200, body: "{}", headers, redirects: [], durationMs: 5 };
    for (const result of [
      { ...success, status: 206 }, { ...success, headers: { ...headers, "content-range": "bytes 0-1/400" } },
      { ...success, bodyIncomplete: true as const }, { ...success, status: 302 },
      { ok: false as const, error: { kind: "http_error" as const, message: "HTTP 401", statusCode: 401, url },
        response: { status: 401, headers, body: "{}", bodyIncomplete: true as const } },
    ]) {
      mockHttpGet.mockReset().mockResolvedValue(result);
      const ctx = withApiOperation();
      const check = await checkRateLimitHeaders(ctx);
      expect(check.data?.measurement).toBe("unmeasured");
      expect((await checkAuthLegibility(ctx)).data?.measurement).toBe("unmeasured");
      expect(check.headers).toEqual({});
    }
  });

  it("uses Swagger securityDefinitions and the documented versioned API base for runtime checks", async () => {
    const spec = {
      swagger: "2.0", host: "example.com", schemes: ["https"], basePath: "/api/v2",
      securityDefinitions: { key: { type: "apiKey", name: "api_key", in: "header", description: "Account key" } },
      security: [{ key: [] }], parameters: { Account: { name: "account", in: "query", required: true } },
      paths: { "/accounts": { get: { parameters: [{ $ref: "#/parameters/Account" }] } }, "/me": { get: {} } },
    };
    expect(checkAuthClarity(spec).status).toBe("pass");
    expect(checkVersioningSignal(spec, {}).data).toMatchObject({ signal: "path", value: "/api/v2" });
    mockHttpGet.mockReset().mockResolvedValue(makeErrorResponse(401));
    const ctx = makeCtx({ shared: { openApiSpec: spec } });
    await checkRateLimitHeaders(ctx);
    await checkAuthLegibility(ctx);
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([ctx.baseUrl + "/api/v2/me", ctx.baseUrl + "/api/v2/me"]);
  });
  it("ignores non-path keys and falls back to the scanned origin", async () => {
    mockHttpGet.mockReset().mockResolvedValue(makeSuccess(""));
    const ctx = makeCtx({ shared: { openApiSpec: {
      paths: { "x-vendor-extension": { get: { security: [{ apiKey: [] }] } } },
    } } });
    await checkRateLimitHeaders(ctx);
    await checkAuthLegibility(ctx);
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([ctx.baseUrl + "/api", ctx.baseUrl + "/api"]);
  });

  it("skips a documented GET whose request URL exceeds the probe bound", async () => {
    const long = "/v1/" + "a".repeat(40_000);
    mockHttpGet.mockReset().mockImplementation(async url => makeErrorResponse(401, { "www-authenticate": "Bearer" }, "", url));
    const ctx = makeCtx({ shared: { openApiSpec: { openapi: "3.0.3", security: [{ key: [] }],
      paths: { [long]: { get: { security: [{ key: [] }] } }, "/items": { get: {} } } } } });
    expect((await checkRateLimitHeaders(ctx)).data).toMatchObject({ probeSource: "operation", probeUrl: ctx.baseUrl + "/items" });
    expect((await checkAuthLegibility(ctx)).data).toMatchObject({ probeSource: "protected_operation", probeUrl: ctx.baseUrl + "/items" });
    const only = makeCtx({ shared: { openApiSpec: { openapi: "3.0.3", paths: { [long]: { get: {} } } } } });
    expect((await checkRateLimitHeaders(only)).data).toMatchObject({ probeSource: "fallback", probeUrl: ctx.baseUrl + "/api" });
    expect(mockHttpGet.mock.calls.every(([url]) => url.length <= 8192)).toBe(true);
  });
  it("probes a documented GET whose request URL is exactly at the probe bound, and skips one a character longer", () => {
    const ctx = makeCtx();
    const path = (href: number) => "/v1/" + "a".repeat(href - ctx.baseUrl.length - 4);
    const spec = (long: string, extra = {}) => ({ shared: { openApiSpec: { openapi: "3.0.3", paths: { [long]: { get: {} }, ...extra } } } });
    expect(selectProbe(makeCtx(spec(path(8192))), "rate")).toEqual({ method: "GET", probeSource: "operation", probeUrl: ctx.baseUrl + path(8192) });
    expect(selectProbe(makeCtx(spec(path(8193), { "/items": { get: {} } })), "rate").probeUrl).toBe(ctx.baseUrl + "/items");
    expect(selectProbe(makeCtx(spec(path(8193))), "rate").probeSource).toBe("fallback");
  });
  it("measures the probe bound on the whole request URL, including a long server base", () => {
    const base = "/" + "b".repeat(8170);
    const oas3 = makeCtx({ shared: { openApiSpec: { openapi: "3.0.3", paths: {
      "/v1/x": { servers: [{ url: base }], get: {} }, "/items": { get: {} } } } } });
    expect(selectProbe(oas3, "rate").probeUrl).toBe(oas3.baseUrl + "/items");
    const swagger = makeCtx({ shared: { openApiSpec: { swagger: "2.0", basePath: base, paths: { "/v1/x": { get: {} } } } } });
    expect(selectProbe(swagger, "rate").probeSource).toBe("fallback");
  });

  it("skips invalid parameter lists and path templates when choosing a rate-limit probe", async () => {
    mockHttpGet.mockReset().mockResolvedValue(makeSuccess(""));
    const ctx = makeCtx({ shared: { openApiSpec: {
      paths: { "/legacy": { get: { parameters: {} as unknown as [] } }, "/users/{id}": { get: {} }, "/list": { get: {} } },
    } } });
    await checkRateLimitHeaders(ctx);
    expect(mockHttpGet.mock.calls[0][0]).toBe(ctx.baseUrl + "/list");
  });
});

describe("checkAuthLegibility (reachable rejections)", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  it("uses RFC 9457 type and nested vendor documentation links as evidence", async () => {
    for (const body of [
      { type: "https://example.com/problems/auth" }, { error: { doc_url: "https://example.com/auth" } },
      { errors: [{ links: { about: "https://example.com/auth" } }] },
      { errors: [{ links: { about: { href: "https://example.com/auth" } } }] },
    ]) {
      mockHttpGet.mockResolvedValue(makeErrorResponse(401, { "www-authenticate": "Bearer", "content-type": "application/vnd.api+json" }, JSON.stringify(body)));
      expect((await checkAuthLegibility(withApiOperation())).status).toBe("pass");
    }
  });

  it("passes when a 401 guides the agent (WWW-Authenticate + JSON + docs_url)", async () => {
    mockHttpGet.mockResolvedValue(
      makeErrorResponse(
        401,
        { "www-authenticate": "Bearer", "content-type": "application/json" },
        JSON.stringify({ error: "unauthorized", docs_url: "https://docs.example.com/auth" }),
      ),
    );
    const result = await checkAuthLegibility(makeCtx());
    expect(result.status).toBe("pass");
  });

  it("is partial when a 403 gives some guidance but not all", async () => {
    mockHttpGet.mockResolvedValue(
      makeErrorResponse(403, { "www-authenticate": "Bearer" }, "Forbidden"),
    );
    const result = await checkAuthLegibility(makeCtx());
    expect(result.status).toBe("partial");
  });

  it("fails (opaque rejection) — NOT 'could not reach' — on a bare 401", async () => {
    mockHttpGet.mockResolvedValue(makeErrorResponse(401, { "content-type": "text/html" }, "<html>login</html>"));
    const result = await checkAuthLegibility(withApiOperation());
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("opaque");
  });

  it("records an unmeasured timeout without attributing missing signals to the API", async () => {
    mockHttpGet.mockResolvedValue({ ok: false, error: { kind: "timeout", message: "timed out", url: "https://example.com/api" } });
    const result = await checkAuthLegibility(makeCtx());
    expect(result.status).toBe("error");
    expect(result.data).toEqual({
      probeUrl: "https://example.com/api", probeSource: "fallback", method: "GET",
      httpStatus: null, measurement: "unmeasured", errorKind: "timeout", signals: [],
    });
  });

  it("tracks the same protected GET from an opaque 401 through partial and full guidance", async () => {
    const ctx = makeCtx({ shared: { openApiSpec: {
      security: [{ bearer: [] }],
      paths: {
        "/public": { get: { security: [] } },
        "/optional": { get: { security: [{ bearer: [] }, {}] } },
        "/users/{id}": { get: {} },
        "/users": { get: {} },
        "/me": { get: { security: [{ bearer: [] }] } },
      },
    } } });
    const structured = { "content-type": "application/problem+json" };
    const url = "https://example.com/me";
    mockHttpGet
      .mockResolvedValueOnce(makeErrorResponse(401, {}, "", url))
      .mockResolvedValueOnce(makeErrorResponse(401, structured, '{"error":"unauthorized"}', url))
      .mockResolvedValueOnce(makeErrorResponse(401, { ...structured, "www-authenticate": "Bearer" }, '{"docs_url":"https://example.com/docs/auth"}', url));
    for (const [status, signals] of [
      ["fail", []],
      ["partial", ["json_error_body"]],
      ["pass", ["www-authenticate", "json_error_body", "docs_url"]],
    ]) {
      const result = await checkAuthLegibility(ctx);
      expect(result.status).toBe(status);
      expect(result.data).toEqual({
        method: "GET", probeUrl: url, responseUrl: url, probeSource: "protected_operation",
        httpStatus: 401, measurement: "challenged", signals,
      });
    }
  });

  it("records the final auth responder separately from the requested URL without exposing credentials", async () => {
    const finalUrl = "https://user:secret@login.example.org/signin?ticket=private#state";
    mockHttpGet.mockResolvedValueOnce(makeErrorResponse(401, {}, "", finalUrl));
    mockHttpGet.mockResolvedValueOnce({ ok: true, url: finalUrl, status: 200, headers: {}, body: "", redirects: [finalUrl], durationMs: 5 });
    for (const httpStatus of [401, 200]) {
      const result = await checkAuthLegibility(makeCtx());
      expect(result.data).toMatchObject({
        probeUrl: "https://example.com/api", responseUrl: "https://login.example.org/signin", responseHasQuery: true, httpStatus,
      });
      expect(JSON.stringify(result.data)).not.toMatch(/secret|ticket|private|#state/);
    }
  });

  it("excludes an anonymous security alternative and respects operation-specific overrides of global auth", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("", {}, 200, "https://example.com/inherited"));
    const ctx = makeCtx({ shared: { openApiSpec: {
      security: [{ bearer: [] }], paths: {
        "/public": { get: { security: [] } }, "/optional": { get: { security: [{}, { token: [] }] } },
        "/inherited": { get: {} },
      },
    } } });
    const result = await checkAuthLegibility(ctx);
    expect(result.data).toMatchObject({
      probeUrl: "https://example.com/inherited", probeSource: "protected_operation",
      httpStatus: 200, measurement: "no_challenge",
    });
  });

  it("selects a literal same-origin server and a protected GET that needs no invented input", async () => {
    mockHttpGet.mockResolvedValue(makeErrorResponse(401));
    const ctx = makeCtx({ shared: { openApiSpec: {
      servers: [{ url: "/v1" }], security: [{ bearer: [] }],
      paths: {
        "/external": { get: { servers: [{ url: "https://api.example.org" }] } },
        "/search": { get: { parameters: [{ in: "query", name: "q", required: true }] } },
        "/tenant": { parameters: [{ in: "header", name: "X-Tenant", required: true }], get: {} },
        "/me": { get: {} },
      },
    } } });
    expect((await checkAuthLegibility(ctx)).data).toMatchObject({ probeUrl: "https://example.com/v1/me", probeSource: "protected_operation" });
    expect(mockHttpGet).toHaveBeenCalledTimes(1);
  });

  it("uses the speculative fallback if the protected API lives elsewhere", async () => {
    mockHttpGet.mockResolvedValue(makeErrorResponse(404));
    const ctx = makeCtx({ shared: { openApiSpec: {
      swagger: "2.0", host: "elsewhere.example.com", basePath: "/v1",
      paths: { "/me": { get: { security: [{ bearer: [] }] } } },
    } } });
    expect((await checkAuthLegibility(ctx)).data).toMatchObject({
      probeUrl: "https://example.com/api", probeSource: "fallback", httpStatus: 404, measurement: "unmeasured",
    });
  });

  it("only credits a structured body and a valid HTTP(S) documentation URL", async () => {
    mockHttpGet.mockResolvedValueOnce(makeErrorResponse(401, { "content-type": "application/json" }, "null"));
    expect((await checkAuthLegibility(makeCtx())).data?.signals).toEqual([]);
    mockHttpGet.mockResolvedValueOnce(makeErrorResponse(401, { "content-type": "application/json" }, '{"docs_url":"http-invalid"}'));
    expect((await checkAuthLegibility(makeCtx())).data?.signals).toEqual(["json_error_body"]);
  });

  it("parses no rejection body of more than 262,144 characters, and leaves the rejection unmeasured", async () => {
    const sized = (length: number) => `{"error":"unauthorized","docs_url":"https://docs.example.com/auth","x":"${"a".repeat(length - 74)}"}`;
    const rejection = (body: string) => makeErrorResponse(401, { "www-authenticate": "Bearer", "content-type": "application/json" }, body);
    mockHttpGet.mockResolvedValue(rejection(sized(262_144)));
    expect((await checkAuthLegibility(withApiOperation())).data?.signals).toEqual(["www-authenticate", "json_error_body", "docs_url"]);
    const body = sized(262_145);
    mockHttpGet.mockResolvedValue(rejection(body));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await checkAuthLegibility(withApiOperation())).toMatchObject({ status: "error", detail: "Authentication rejection body too large to inspect",
        data: { measurement: "unmeasured", signals: [] } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it("distinguishes an edge challenge from a measured API rejection", async () => {
    mockHttpGet.mockResolvedValue({
      ok: false, error: { kind: "bot_protected", statusCode: 403, message: "Bot protection detected", url: "https://example.com/api" },
      response: { status: 403, headers: { "server": "cloudflare" }, body: "Browser verification" },
    });
    const result = await checkAuthLegibility(makeCtx());
    expect(result.status).toBe("error");
    expect(result.data).toMatchObject({ measurement: "unmeasured", httpStatus: 403 });
  });
});

describe("checkAuthClarity", () => {
  it("returns pass when schemes defined with descriptions and security applied", () => {
    const spec: ParsedOpenApiSpec = { components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "JWT Bearer token" } } }, security: [{ bearerAuth: [] }] };
    expect(checkAuthClarity(spec).status).toBe("pass");
  });
  it("returns partial when schemes defined but no descriptions", () => {
    const spec: ParsedOpenApiSpec = { components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } }, security: [{ bearerAuth: [] }] };
    expect(checkAuthClarity(spec).status).toBe("partial");
  });
  it("returns partial when schemes defined but not applied", () => {
    const spec: ParsedOpenApiSpec = { components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", description: "JWT" } } }, paths: { "/users": { get: {} } } };
    expect(checkAuthClarity(spec).status).toBe("partial");
  });
  it("returns fail when no schemes defined", () => {
    expect(checkAuthClarity({ paths: {} }).status).toBe("fail");
  });
  it("returns fail for undefined spec", () => {
    expect(checkAuthClarity(undefined).status).toBe("fail");
  });
});

describe("checkAuthLegibility", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });
  it("returns pass when 401 has WWW-Authenticate + JSON body + docs URL", async () => {
    mockHttpGet.mockResolvedValue(makeErrorResponse(
      401,
      { "www-authenticate": "Bearer", "content-type": "application/json" },
      JSON.stringify({ error: "unauthorized", docs_url: "https://docs.example.com/auth" }),
    ));
    expect((await checkAuthLegibility(makeCtx())).status).toBe("pass");
  });
  it("returns partial when 401 has JSON body but no WWW-Authenticate", async () => {
    mockHttpGet.mockResolvedValue(makeErrorResponse(401, { "content-type": "application/json" }, JSON.stringify({ error: "unauthorized" })));
    expect((await checkAuthLegibility(makeCtx())).status).toBe("partial");
  });
  it("returns fail when 401 returns HTML", async () => {
    mockHttpGet.mockResolvedValue(makeErrorResponse(401, { "content-type": "text/html" }, "<html>Login</html>"));
    expect((await checkAuthLegibility(withApiOperation())).status).toBe("fail");
  });
  it("returns partial when endpoint returns 200 (no auth required)", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess('{"ok":true}', { "content-type": "application/json" }, 200));
    expect((await checkAuthLegibility(makeCtx())).status).toBe("partial");
  });
  it("reports an unmeasured probe when no HTTP status is available", async () => {
    mockHttpGet.mockResolvedValue(makeFailure());
    expect((await checkAuthLegibility(makeCtx())).status).toBe("error");
  });
});

describe("extractTosUrl", () => {
  const site = "https://example.com";
  it("skips third-party Terms URLs and accepts a provider subdomain", () => {
    const other = "https://example.com.other.test/terms";
    const firstParty = "https://legal.example.com/terms";
    expect(extractTosUrl(other, site)).toBeNull();
    expect(extractTosUrl(other + " " + firstParty, site)).toBe(firstParty);
    expect(extractTosUrl(site + "/terms", "https://www.example.com")).toBe(site + "/terms");
  });
  it("strips a mixed trailing punctuation run and keeps inner dots", () => {
    expect(extractTosUrl("See https://example.com/tos.v2;:!?}.", site)).toBe("https://example.com/tos.v2");
    expect(extractTosUrl("https://example.com/terms...html", site)).toBe("https://example.com/terms...html");
  });
  it("accepts path segments and ignores unrelated words or query parameters", () => {
    expect(extractTosUrl("https://example.com/termstore https://example.com/?next=/terms", site)).toBeNull();
    expect(extractTosUrl("https://example.com/tos?lang=en", site)).toBe("https://example.com/tos?lang=en");
  });
  it("extracts clean URL with /terms as path segment", () => {
    expect(extractTosUrl("See https://example.com/terms for details", site)).toBe("https://example.com/terms");
  });
  it("strips trailing parenthesis from markdown-style link", () => {
    expect(extractTosUrl("(https://example.com/terms)", site)).toBe("https://example.com/terms");
  });
  it("strips trailing period", () => {
    expect(extractTosUrl("Visit https://example.com/tos.", site)).toBe("https://example.com/tos");
  });
  it("rejects a generic legal path", () => {
    expect(extractTosUrl('{"url":"https://example.com/legal"}', site)).toBeNull();
  });
  it("returns null for text with no ToS URL", () => {
    expect(extractTosUrl("No URLs here at all", site)).toBeNull();
  });
  it("returns null for invalid URL-like string", () => {
    expect(extractTosUrl("https://not a valid url/terms", site)).toBeNull();
  });
  it("rejects denial-of-service as a false positive", () => {
    expect(extractTosUrl("https://example.com/blog/denial-of-service-issues-html.md", site)).toBeNull();
  });
  it("rejects internal-tools as a false positive", () => {
    expect(extractTosUrl("https://example.com/analytics-overview", site)).toBeNull();
  });
  it("falls through garbled first match to valid second match", () => {
    const text = "[https://:::bad/terms] and https://example.com/tos";
    expect(extractTosUrl(text, site)).toBe("https://example.com/tos");
  });
  it("rejects a localized legal landing page", () => {
    expect(extractTosUrl("https://example.com/legal/en-us", site)).toBeNull();
  });
  it("matches /terms-of-service as a path segment", () => {
    expect(extractTosUrl("https://example.com/terms-of-service", site)).toBe("https://example.com/terms-of-service");
  });
  it("prefers /terms over /legal when both present", () => {
    const text = "See https://example.com/legal/restricted and https://example.com/terms for details";
    expect(extractTosUrl(text, site)).toBe("https://example.com/terms");
  });
  it("rejects a legal privacy policy as a terms link", () => {
    const text = "See https://example.com/legal/privacy for details";
    expect(extractTosUrl(text, site)).toBeNull();
  });
});

describe("extractTosUrlFromHtml", () => {
  it("accepts the site's Terms label with wrapped words and skips third-party paths and labels", () => {
    const site = "https://example.com";
    const notice = '<a href="https://other.test/terms">Terms</a><a href="https://other.test/legal">Terms of Service</a>';
    expect(extractTosUrlFromHtml(notice, site)).toBeNull();
    expect(extractTosUrlFromHtml(notice + '<a href="https://legal.example.com/policy">Terms&nbsp;of\n Service</a>', site))
      .toBe("https://legal.example.com/policy");
  });
  it("accepts the Terms and Conditions anchor label", () => {
    expect(extractTosUrlFromHtml('<a href="/legal">Terms &amp; Conditions</a>', "https://example.com")).toBe("https://example.com/legal");
  });
  it("retains the finding when the URL exceeds the report limit", () => {
    const link = "https://example.com/terms?q=" + "x".repeat(2048);
    const check = checkTosUrl(undefined, link, null, "https://example.com");
    expect(check).toMatchObject({ status: "partial", data: { url: null, urlOmitted: true } });
    expect(check.detail).not.toContain(link);
  });
  const base = "https://example.com";
  it("reads terms file extensions and explicit anchor text", () => {
    expect(extractTosUrlFromHtml('<a href=/terms.html>Policy</a>', base)).toBe(base + "/terms.html");
    expect(extractTosUrlFromHtml('<a href=/legal/1><span>Terms of use</span></a>', base)).toBe(base + "/legal/1");
  });

  it("extracts ToS URL from anchor tag", () => {
    expect(extractTosUrlFromHtml('<a href="https://example.com/terms">Terms</a>', base)).toBe("https://example.com/terms");
  });
  it("ignores a footer privacy link", () => {
    expect(extractTosUrlFromHtml('<footer><a href="https://example.com/legal/privacy">Privacy</a></footer>', base)).toBeNull();
  });
  it("resolves relative URLs using baseUrl", () => {
    expect(extractTosUrlFromHtml('<a href="/terms">Terms</a>', base)).toBe("https://example.com/terms");
  });
  it("requires a terms label for an opaque legal path", () => {
    expect(extractTosUrlFromHtml('<a href="/legal/en-us">Legal</a>', base)).toBeNull();
  });
  it("returns null when no ToS link in HTML", () => {
    expect(extractTosUrlFromHtml('<a href="https://example.com/about">About</a>', base)).toBeNull();
  });
  it("skips javascript: links", () => {
    expect(extractTosUrlFromHtml('<a href="javascript:void(0)">Terms</a>', base)).toBeNull();
  });
  it("prefers /terms over /legal when both present", () => {
    const html = '<a href="/legal/privacy">Legal</a><a href="/terms">Terms</a>';
    expect(extractTosUrlFromHtml(html, base)).toBe("https://example.com/terms");
  });
  it("rejects a legal privacy policy as a terms link", () => {
    const html = '<a href="/legal/privacy">Legal</a>';
    expect(extractTosUrlFromHtml(html, base)).toBeNull();
  });
  it("resolves links against the first base element, wherever it appears", () => {
    const page = "https://example.com/en/";
    expect(extractTosUrlFromHtml('<base href="/docs/"><base href="/ignored/"><a href="legal/terms">Terms</a>', page)).toBe("https://example.com/docs/legal/terms");
    expect(extractTosUrlFromHtml('<a href="legal/terms">Terms</a><base href="https://example.com/de/">', page)).toBe("https://example.com/de/legal/terms");
    expect(extractTosUrlFromHtml('<base href="/terms/"><a href="1">Policy</a>', base)).toBe("https://example.com/terms/1");
    expect(extractTosUrlFromHtml('<base href="/docs/"><a href="legal/terms">Terms</a>', "http://example.com/en/")).toBe("http://example.com/docs/legal/terms");
  });
  it("finds a link named Terms after another link to the same address", () => {
    expect(extractTosUrlFromHtml('<a href="/legal">Legal</a><a href="/legal">Terms of Service</a>', base)).toBe("https://example.com/legal");
    expect(extractTosUrlFromHtml('<a href="mailto:a@example.com">Legal</a><a href="mailto:a@example.com">Terms</a>', base)).toBeNull();
  });
  it("skips a base element without an href and stops at one whose href cannot be read", () => {
    const page = "https://example.com/en/";
    expect(extractTosUrlFromHtml('<base target="_blank"><base href="/docs/"><a href="legal/terms">Terms</a>', page)).toBe("https://example.com/docs/legal/terms");
    expect(extractTosUrlFromHtml('<base href="http://[x"><base href="/docs/"><a href="legal/terms">Terms</a>', page)).toBe("https://example.com/en/legal/terms");
  });
  it("resolves no relative link under a base href too long to use", () => {
    const page = "https://example.com/en/";
    const long = `<base href="https://example.com/${"p".repeat(8192)}/"><base href="/docs/">`;
    // The page's relative links point under that base, not under the page URL or a later base.
    expect(extractTosUrlFromHtml(long + '<a href="legal/terms">Terms</a>', page)).toBeNull();
    expect(extractTosUrlFromHtml(long + '<a href="https://example.com/legal/terms">Terms</a>', page)).toBe("https://example.com/legal/terms");
  });
  it("resolves relative links under a base href that is too long only in its query or fragment", () => {
    const page = "https://example.com/en/";
    const long = "x".repeat(9000);
    // No link inherits the base's fragment, and a link with a path does not inherit its query.
    expect(extractTosUrlFromHtml(`<base href="/docs/#${long}"><a href="legal/terms">Terms</a>`, page)).toBe("https://example.com/docs/legal/terms");
    expect(extractTosUrlFromHtml(`<base href="/docs/?session=${long}"><a href="legal/terms">Terms</a>`, page)).toBe("https://example.com/docs/legal/terms");
    expect(extractTosUrlFromHtml(`<base href="/docs/?session=${long}"><a href="/terms">Terms</a>`, page)).toBe("https://example.com/terms");
    // A link that is only a query keeps the base's path, and is no longer than the link itself.
    expect(extractTosUrlFromHtml(`<base href="/docs/?session=${long}"><a href="?page=terms">Terms</a>`, page)).toBe("https://example.com/docs/?page=terms");
  });
});

describe("checkTosUrl", () => {
  const base = "https://example.com";
  it.each([
    ["3.1.0", [], "https://docs.other.test/specs/terms"],
    ["3.0.3", [{ url: "https://api.other.test/v1/" }], "https://api.other.test/v1/terms"],
    ["3.0.3", [{ url: "../api/" }], "https://docs.other.test/api/terms"],
    ["3.0.3", [], "https://docs.other.test/terms"],
  ] as const)("resolves provider-declared Terms against the base for OpenAPI %s", (openapi, servers, expected) => {
    const spec = { openapi, servers, info: { termsOfService: "terms" } };
    expect(checkTosUrl(spec, null, null, base, { documentUrl: "https://docs.other.test/specs/openapi.json" }))
      .toMatchObject({ status: "pass", data: { source: "spec", url: expected } });
  });
  it("returns pass when spec has termsOfService", () => {
    expect(checkTosUrl({ info: { termsOfService: "https://example.com/tos" } }, null, null, base).status).toBe("pass");
  });
  it("returns partial when ToS URL found in llms.txt", () => {
    expect(checkTosUrl(undefined, "Check our https://example.com/terms for details", null, base).status).toBe("partial");
  });
  it("returns partial when ToS URL found in page HTML", () => {
    const result = checkTosUrl(undefined, null, '<a href="https://example.com/legal">Terms</a>', base);
    expect(result.status).toBe("partial");
    expect(result.data?.source).toBe("page");
    expect(result.data?.url).toBe("https://example.com/legal");
  });
  it("returns partial when ToS found via relative URL in page HTML", () => {
    const result = checkTosUrl(undefined, null, '<a href="/terms-of-service">Terms</a>', base);
    expect(result.status).toBe("partial");
    expect(result.data?.url).toBe("https://example.com/terms-of-service");
  });
  it("returns fail when no ToS found anywhere", () => {
    expect(checkTosUrl(undefined, null, null, base).status).toBe("fail");
  });
  it("takes the page's link as Standards read it, and does not parse the page again", () => {
    const page = '<a href="/terms-of-service">Terms</a>';
    expect(checkTosUrl(undefined, null, page, base, { pageTermsUrl: "https://example.com/legal/terms" }).data).toEqual({ source: "page", url: "https://example.com/legal/terms" });
    expect(checkTosUrl(undefined, null, page, base, { pageTermsUrl: null }).status).toBe("fail");
  });
});

describe("checkContactInfo", () => {
  it("skips empty contacts and extracts a later mailto address", () => {
    const body = "Contact:\nExpires: 2099-01-01T00:00:00Z\nContact: mailto:help@example.com";
    expect(checkContactInfo(undefined, body).data).toEqual({ email: "help@example.com", url: null });
  });

  it("returns pass when spec has contact email", () => {
    expect(checkContactInfo({ info: { contact: { email: "api@example.com" } } }, null).status).toBe("pass");
  });
  it("returns partial when contact found in security.txt", () => {
    const result = checkContactInfo(undefined, "Contact: mailto:security@example.com\nExpires: 2027-01-01");
    expect(result.status).toBe("partial");
    expect(result.detail).toContain("security.txt");
  });
  it("retains spec contact findings whose values exceed the report limit", () => {
    const email = "e".repeat(2048) + "@example.com";
    const url = "https://example.com/" + "c".repeat(2048);
    const both = checkContactInfo({ info: { contact: { email, url } } }, null);
    expect(both).toMatchObject({ status: "pass", data: { email: null, emailOmitted: true, url: null, urlOmitted: true } });
    expect(both.detail).not.toContain("eeee");
    expect(both.detail).not.toContain("cccc");
    const one = checkContactInfo({ info: { contact: { email: "api@example.com", url } } }, null);
    expect(one).toMatchObject({ status: "pass", data: { email: "api@example.com", url: null, urlOmitted: true } });
    expect(one.data).not.toHaveProperty("emailOmitted");
    expect(one.detail).toContain("api@example.com");
  });
  it.each([
    ["https://example.com/" + "s".repeat(2048), { email: null, url: null, urlOmitted: true }],
    ["mailto:" + "s".repeat(2048) + "@example.com", { email: null, emailOmitted: true, url: null }],
  ])("retains a security.txt contact whose value exceeds the report limit (%#)", (contact, data) => {
    const check = checkContactInfo(undefined, `Contact: ${contact}\nExpires: 2030-01-01T00:00:00Z`);
    expect(check).toMatchObject({ status: "partial", data });
    expect(check.detail).not.toContain("ssss");
  });
  it("keeps a spec contact value of exactly the display bound and omits one a character longer", () => {
    const email = (n: number) => "e".repeat(n - 12) + "@example.com";
    const url = (n: number) => "https://example.com/" + "c".repeat(n - 20);
    expect(checkContactInfo({ info: { contact: { email: email(2048), url: url(2048) } } }, null).data)
      .toEqual({ email: email(2048), url: url(2048) });
    expect(checkContactInfo({ info: { contact: { email: email(2049), url: url(2049) } } }, null).data)
      .toEqual({ email: null, emailOmitted: true, url: null, urlOmitted: true });
  });
  it("bounds a security.txt contact on the value it stores: the mailto address or the URL", () => {
    const contact = (value: string) => checkContactInfo(undefined, `Contact: ${value}\nExpires: 2030-01-01T00:00:00Z`).data;
    const email = (n: number) => "s".repeat(n - 12) + "@example.com";
    const url = (n: number) => "https://example.com/" + "s".repeat(n - 20);
    expect(contact("mailto:" + email(2048))).toEqual({ email: email(2048), url: null });
    expect(contact("mailto:" + email(2049))).toEqual({ email: null, emailOmitted: true, url: null });
    expect(contact(url(2048))).toEqual({ email: null, url: url(2048) });
    expect(contact(url(2049))).toEqual({ email: null, url: null, urlOmitted: true });
  });
  it.each(["?subject=", "#"])("prints no security.txt mailto URI whose %s part exceeds the report limit", part => {
    const check = checkContactInfo(undefined, `Contact: mailto:sec@example.com${part}${"q".repeat(3000)}\nExpires: 2030-01-01T00:00:00Z`);
    expect(check).toEqual({ id: "context_contact_info", label: "Contact Info", status: "partial",
      detail: "Contact info found in security.txt (URI exceeds display limit)", data: { email: "sec@example.com", url: null } });
  });
  it("prints a security.txt mailto URI of exactly the display bound and none a character longer", () => {
    const uri = (n: number) => "mailto:sec@example.com?subject=" + "q".repeat(n - 31);
    const detail = (value: string) => checkContactInfo(undefined, `Contact: ${value}\nExpires: 2030-01-01T00:00:00Z`).detail;
    expect(detail(uri(2048))).toBe("Contact info found in security.txt: " + uri(2048));
    expect(detail(uri(2049))).toBe("Contact info found in security.txt (URI exceeds display limit)");
  });
  it("reports what Standards read from security.txt as it reports the file", () => {
    // Standards hands over the finding, not the file, which can be megabytes.
    for (const contact of ["mailto:sec@example.com?subject=report", "https://example.com/security", "mailto:" + "a".repeat(3000) + "@example.com"]) {
      const body = `# policy\nContact: ${contact}\nExpires: 2030-01-01T00:00:00Z`;
      const read = securityTxtContact(body);
      expect(read).not.toBeNull();
      expect(JSON.stringify(read).length).toBeLessThan(4200);
      expect(checkContactInfo(undefined, read)).toEqual(checkContactInfo(undefined, body));
    }
    expect(securityTxtContact("Expires: 2030-01-01T00:00:00Z")).toBeNull();
    // The spec's contact still comes first.
    expect(checkContactInfo({ info: { contact: { email: "api@example.com" } } }, securityTxtContact("Contact: mailto:sec@example.com")).detail)
      .toBe("Contact info found in spec: email: api@example.com");
  });
  it("returns fail when no contact info anywhere", () => {
    expect(checkContactInfo(undefined, null).status).toBe("fail");
  });
});

describe("checkVersioningSignal", () => {
  it.each(["/apis/apps/v1beta1/deployments", "/v1beta/models", "/v2alpha1/x", "/v1rc2", "/V1BETA/x"])("recognizes prerelease version segment %s", path => {
    expect(checkVersioningSignal({ paths: { [path]: {} } }, {})).toMatchObject({ status: "pass", data: { signal: "path", value: path } });
  });
  it.each(["/v1betax/y", "/version/x", "/v1-beta/x"])("rejects a partial version match in %s", path => {
    expect(checkVersioningSignal({ paths: { [path]: {} } }, {}).status).toBe("fail");
  });
  it("detects complete version segments on server URLs and rejects blank headers", () => {
    expect(checkVersioningSignal({ servers: [{ url: "https://api.example.com/api/v2.1" }] }, {}).status).toBe("pass");
    expect(checkVersioningSignal(undefined, { "api-version": " " }).status).toBe("fail");
  });

  it("returns pass when path-based versioning found in spec", () => {
    expect(checkVersioningSignal({ paths: { "/v2/users": { get: {} } } }, {}).status).toBe("pass");
  });
  it("returns pass when version header found", () => {
    expect(checkVersioningSignal(undefined, { "x-api-version": "2.1" }).status).toBe("pass");
  });
  it("returns partial when spec info.version exists", () => {
    expect(checkVersioningSignal({ info: { version: "1.0.0" } }, {}).status).toBe("partial");
  });
  it("retains versioning findings whose values exceed the report limit", () => {
    const long = "/v1/" + "a".repeat(2048);
    const path = checkVersioningSignal({ paths: { [long]: { get: {} } } }, {});
    expect(path).toMatchObject({ status: "pass", data: { signal: "path", value: null, valueOmitted: true } });
    expect(path.detail).not.toContain(long);
    expect(checkVersioningSignal({ paths: { [long]: { get: {} }, "/v2/users": { get: {} } } }, {}).data)
      .toEqual({ signal: "path", value: "/v2/users" });
    const version = checkVersioningSignal({ info: { version: "x".repeat(2049) } }, {});
    expect(version).toMatchObject({ status: "partial", data: { signal: "spec_info", value: null, valueOmitted: true } });
    expect(version.detail).not.toContain("xxxx");
  });
  it("keeps a versioning value of exactly the display bound and omits one a character longer", () => {
    const path = (n: number) => "/v1/" + "a".repeat(n - 4);
    expect(checkVersioningSignal({ paths: { [path(2048)]: { get: {} } } }, {}).data).toEqual({ signal: "path", value: path(2048) });
    expect(checkVersioningSignal({ paths: { [path(2049)]: { get: {} } } }, {}).data).toEqual({ signal: "path", value: null, valueOmitted: true });
    const version = (n: number) => "1." + "0".repeat(n - 2);
    expect(checkVersioningSignal({ info: { version: version(2048) } }, {}).data).toEqual({ signal: "spec_info", value: version(2048) });
    expect(checkVersioningSignal({ info: { version: version(2049) } }, {}).data).toEqual({ signal: "spec_info", value: null, valueOmitted: true });
    // A header is stored with its name.
    const header = (n: number) => "2".repeat(n - "x-api-version: ".length);
    expect(checkVersioningSignal(undefined, { "x-api-version": header(2048) }).data).toEqual({ signal: "header", value: "x-api-version: " + header(2048) });
    const longHeader = checkVersioningSignal(undefined, { "x-api-version": header(2049) });
    expect(longHeader).toEqual({ id: "context_versioning_signal", label: "Versioning Signal", status: "pass",
      detail: "Version header found (value exceeds display limit)", data: { signal: "header", value: null, valueOmitted: true } });
  });
  it("reports a version header that fits when an earlier one is too long to show", () => {
    const long = "2".repeat(3000);
    expect(checkVersioningSignal(undefined, { "x-api-version": long, "api-version": "2024-01-01" }).data)
      .toEqual({ signal: "header", value: "api-version: 2024-01-01" });
    expect(checkVersioningSignal(undefined, { "x-api-version": long, "api-version": " ", "x-version": "7" }).data)
      .toEqual({ signal: "header", value: "x-version: 7" });
    expect(checkVersioningSignal(undefined, { "x-api-version": long, "x-version": long }).data)
      .toEqual({ signal: "header", value: null, valueOmitted: true });
    // A versioned path still outranks a header, shown or not.
    expect(checkVersioningSignal({ paths: { ["/v1/" + "a".repeat(2048)]: {} } }, { "x-api-version": "2" }).data)
      .toEqual({ signal: "path", value: null, valueOmitted: true });
    // A header still outranks the spec's own version, shown or not.
    expect(checkVersioningSignal({ info: { version: "1.0.0" } }, { "api-version": long }).data)
      .toEqual({ signal: "header", value: null, valueOmitted: true });
  });
  it("returns fail when no versioning signal", () => {
    expect(checkVersioningSignal(undefined, {}).status).toBe("fail");
  });
});

describe("checkAgentsJson", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });
  it("returns pass when agents.json found with valid JSON", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess('{"name":"Test Agent"}', { "content-type": "application/json" }));
    expect((await checkAgentsJson("https://example.com")).status).toBe("pass");
  });
  it.each(["<html>Home</html>", "[]", "null", "42"])("rejects unrelated response %s", async body => {
    mockHttpGet.mockResolvedValue(makeSuccess(body));
    expect((await checkAgentsJson("https://example.com")).status).toBe("fail");
  });

  it("fails when agents.json contains invalid JSON", async () => {
    mockHttpGet.mockResolvedValue(makeSuccess("not json", { "content-type": "application/json" }));
    expect((await checkAgentsJson("https://example.com")).status).toBe("fail");
  });
  it("parses no agents.json of more than 262,144 characters, and leaves it unmeasured", async () => {
    const sized = (length: number) => `{"name":"Test Agent","x":"${"a".repeat(length - 28)}"}`;
    mockHttpGet.mockResolvedValue(makeSuccess(sized(262_144), { "content-type": "application/json" }));
    expect((await checkAgentsJson("https://example.com")).status).toBe("pass");
    const body = sized(262_145);
    mockHttpGet.mockResolvedValue(makeSuccess(body, { "content-type": "application/json" }));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await checkAgentsJson("https://example.com")).toMatchObject({ status: "error", detail: "agents.json could not be fully measured", data: { measured: false } });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
  it.each([
    ["a list", `[${'"a",'.repeat(70_000)}"a"]`],
    ["text", "word ".repeat(60_000)],
  ])("still reports %s of more than 262,144 characters as a miss, unparsed", async (_label, body) => {
    // Whatever its length, a body that does not open an object is not the object the check looks for.
    mockHttpGet.mockResolvedValue(makeSuccess(body, { "content-type": "application/json" }));
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await checkAgentsJson("https://example.com")).toMatchObject({ status: "fail", detail: "agents.json did not contain a JSON object" });
      expect(parse.mock.calls.filter(([text]) => text === body)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });
  it("returns fail when agents.json not found", async () => {
    mockHttpGet.mockResolvedValue(makeFailure(404));
    expect((await checkAgentsJson("https://example.com")).status).toBe("fail");
  });
});

describe("context checks under request-budget exhaustion", () => {
  const budgetDenied = {
    ok: false as const,
    error: { kind: "request_budget_exhausted" as const, message: "Scan request budget exhausted", url: "https://example.com/api" },
  };

  it("rate-limit check reports error and clears probe headers", async () => {
    mockHttpGet.mockResolvedValue(budgetDenied);
    const ctx = makeCtx();
    const check = await checkRateLimitHeaders(ctx);
    expect(check.status).toBe("error");
    expect(check.headers).toEqual({});
  });

  it("auth legibility reports error when the probe was denied", async () => {
    mockHttpGet.mockResolvedValue(budgetDenied);
    const check = await checkAuthLegibility(makeCtx());
    expect(check.status).toBe("error");
  });

  it("agents.json reports error when the probe was denied", async () => {
    mockHttpGet.mockResolvedValue(budgetDenied);
    const check = await checkAgentsJson("https://example.com");
    expect(check.status).toBe("error");
  });
});

describe("protected operation OAuth metadata inventory", () => {
  const origin = "https://example.com";
  const metadata = origin + "/.well-known/oauth-protected-resource/api";
  const issuer = origin + "/tenant";
  const serverUrl = origin + "/.well-known/oauth-authorization-server/tenant";
  const header = 'Basic realm="a,b", Bearer realm="api", resource_metadata="' + metadata + '"';
  const valid = { resource: origin + "/api", authorization_servers: [issuer] };
  const server = { issuer, registration_endpoint: origin + "/register", device_authorization_endpoint: origin + "/device",
    token_endpoint: origin + "/token" };
  beforeEach(() => { mockHttpGet.mockReset(); });
  function setup(challenge: string, resource: unknown = valid, authorization = server) {
    mockHttpGet.mockImplementation(async url => {
      if (url === origin + "/api") return makeErrorResponse(401, { "www-authenticate": challenge });
      if (url === metadata && resource === null) return makeFailure(503);
      if (url !== metadata && url !== serverUrl) throw new Error("Unexpected metadata request");
      return makeSuccess(JSON.stringify(url === metadata ? resource : authorization), { "content-type": "application/json" }, 200, url);
    });
  }
  it("binds the selected protected GET and issuer, with two direct metadata GETs and zero action requests", async () => {
    setup(header);
    const check = await checkAuthLegibility(withApiOperation());
    expect(check.status).toBe("partial");
    expect(check.data?.oauth).toMatchObject({ verification: "verified", issuer, resourceMetadata: metadata,
      registrationEndpoint: origin + "/register", deviceAuthorizationEndpoint: origin + "/device" });
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([origin + "/api", metadata, serverUrl]);
    for (const [,opts] of mockHttpGet.mock.calls.slice(1)) expect(opts).toMatchObject({ retry: false, maxRedirects: 0 });
  });
  it("keeps discovery within the protected resource's origin when an issuer path starts with an empty segment", async () => {
    const issuerPath = "//tenant";
    setup(header, { ...valid, authorization_servers: [origin + issuerPath] });
    const original = mockHttpGet.getMockImplementation()!;
    mockHttpGet.mockImplementation((url, opts) => url === metadata || url === origin + "/api"
      ? original(url, opts) : Promise.resolve(makeFailure(404)));
    expect((await checkAuthLegibility(withApiOperation())).data?.oauth).toEqual({
      verification: "unavailable", resourceMetadata: metadata, issuer: origin + issuerPath,
    });
    expect(mockHttpGet.mock.calls.map(([url]) => url)).toEqual([origin + "/api", metadata,
      origin + "/.well-known/oauth-authorization-server" + issuerPath, origin + "/.well-known/openid-configuration" + issuerPath]);
  });
  it("verifies long URLs without recording locations that exceed the display limit", async () => {
    const long = origin + "/" + "a".repeat(2048);
    const metadataUrl = long + "/prm";
    const issuerUrl = long + "/issuer";
    mockHttpGet.mockImplementation(async url => {
      if (url === origin + "/api") return makeErrorResponse(401, { "www-authenticate": 'Bearer resource_metadata="' + metadataUrl + '"' });
      const body = url === metadataUrl ? { ...valid, authorization_servers: [issuerUrl] } :
        { issuer: issuerUrl, registration_endpoint: long + "/register", device_authorization_endpoint: long + "/device" };
      return makeSuccess(JSON.stringify(body), { "content-type": "application/json" }, 200, url);
    });
    expect((await checkAuthLegibility(withApiOperation())).data?.oauth).toEqual({
      verification: "verified", resourceMetadataOmitted: true, issuerOmitted: true,
      registrationEndpointOmitted: true, deviceAuthorizationEndpointOmitted: true,
    });
  });
  it("passes the configured timeout to the GET probe, OAuth metadata and agents.json", async () => {
    setup(header);
    const ctx = withApiOperation();
    ctx.options.timeout = 21_000;
    await checkAuthLegibility(ctx);
    mockHttpGet.mockResolvedValue(makeFailure(404));
    await checkAgentsJson(origin, ctx.options.timeout);
    expect(mockHttpGet.mock.calls).toHaveLength(4);
    for (const [, opts] of mockHttpGet.mock.calls) expect(opts?.timeout).toBe(21_000);
  });
  it.each([issuer + "/.well-known/openid-configuration", origin + "/.well-known/openid-configuration/tenant"])(
    "accepts issuer-bound OpenID metadata at %s after explicit misses", async oidc => {
      setup(header);
      const original = mockHttpGet.getMockImplementation()!;
      mockHttpGet.mockImplementation(async (url, opts) => {
        if (url === oidc) return makeSuccess(JSON.stringify(server), { "content-type": "application/json" }, 200, url);
        if (url === serverUrl || url.includes("openid-configuration")) return makeFailure(404);
        return original(url, opts);
      });
      expect((await checkAuthLegibility(withApiOperation())).data?.oauth).toMatchObject({ verification: "verified", issuer });
    });
  it.each([metadata, serverUrl])("treats a ranged HTTP 200 metadata document as incomplete", async partial => {
    setup(header);
    const original = mockHttpGet.getMockImplementation()!;
    mockHttpGet.mockImplementation(async (url, opts) => {
      const response = await original(url, opts);
      if (url === partial && response.ok) response.headers["content-range"] = "bytes 0-60/140";
      return response;
    });
    expect((await checkAuthLegibility(withApiOperation())).data?.oauth).toMatchObject({ verification: "unavailable" });
    expect(mockHttpGet).toHaveBeenCalledTimes(partial === metadata ? 2 : 3);
  });
  it.each([
    ["wrong resource", { ...valid, resource: origin + "/other" }, server, "invalid_binding", 2],
    ["wrong issuer", valid, { ...server, issuer: origin + "/other" }, "invalid_binding", 3],
    ["external issuer", { ...valid, authorization_servers: ["https://identity.example"] }, server, "external", 2],
    ["unavailable document", null, server, "unavailable", 2],
  ] as const)("retains %s without associating an endpoint", async (_name, resource, as, verification, calls) => {
    setup(header, resource, as);
    const check = await checkAuthLegibility(withApiOperation());
    expect(check.data?.oauth).toMatchObject({ verification });
    expect(check.data?.oauth).not.toHaveProperty("registrationEndpoint");
    expect(mockHttpGet).toHaveBeenCalledTimes(calls);
  });
  it.each(['ApiKey realm="catalog"', 'Bearer realm="api", Basic resource_metadata="' + metadata + '"'])("ignores metadata outside a Bearer challenge", async value => {
    setup(value);
    expect((await checkAuthLegibility(withApiOperation())).data?.oauth).toBeUndefined();
    expect(mockHttpGet).toHaveBeenCalledTimes(1);
  });
  it("retains an external protected-resource metadata link without fetching it", async () => {
    setup('Bearer resource_metadata="https://auth.example/metadata"');
    expect((await checkAuthLegibility(withApiOperation())).data?.oauth).toMatchObject({ verification: "external" });
    expect(mockHttpGet).toHaveBeenCalledTimes(1);
  });
  it("keeps a challenge on a fallback GET separate from protected-operation metadata", async () => {
    setup(header);
    expect((await checkAuthLegibility(makeCtx())).data?.oauth).toBeUndefined();
    expect(mockHttpGet).toHaveBeenCalledTimes(1);
  });
});

describe("API probe inspection budget", () => {
  it("marks rate and auth probes unmeasured when selecting an operation exceeds the limit", async () => {
    mockHttpGet.mockReset();
    const charge = vi.spyOn(SchemaWorkBudget.prototype, "charge").mockImplementation(() => { throw new SchemaWorkLimit(); });
    try {
      const ctx = withApiOperation();
      expect((await readRateLimits(ctx)).check).toMatchObject({ status: "error", data: { measured: false } });
      expect(await checkAuthLegibility(ctx)).toMatchObject({ status: "error", data: { measured: false } });
      expect(mockHttpGet).not.toHaveBeenCalled();
    } finally {
      charge.mockRestore();
    }
  });
});

describe("published Terms links", () => {
  it("skips an overlong hostname and uses the next valid Terms URL", () => {
    const html = `<a href="https://${"a".repeat(64)}/terms">Terms</a> <a href="/terms">Terms</a>`;
    expect(extractTosUrlFromHtml(html, "https://example.test")).toBe("https://example.test/terms");
  });
});

it("recognizes the documented default in a versioned server URL template", () => {
  const spec = { servers: [{ url: "/{version}/api", variables: { version: { default: "v2" } } }] };
  expect(checkVersioningSignal(spec, {})).toMatchObject({ status: "pass", data: { signal: "path", value: "/v2/api" } });
});
