import { describe, it, expect, vi, beforeEach } from "vitest";
import { httpGet } from "../../../utils/http-client.js";
import { checkOpenApi } from "../openapi.js";
import { makeSuccess, make404, make401, makeOpenApiJson } from "./openapi-fixtures.js";

vi.mock("../../../utils/http-client.js", () => ({ httpGet: vi.fn() }));
const mockHttpGet = vi.mocked(httpGet);

describe("OpenAPI webhooks and callbacks", () => {
  beforeEach(() => { mockHttpGet.mockReset(); });

  // --- Webhook/Callback extraction ---

  it("returns hasWebhooks true for OpenAPI 3.1 spec with top-level webhooks", async () => {
    const spec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Test" },
      paths: {},
      webhooks: {
        orderStatusChanged: {
          post: { summary: "Order status update" },
        },
      },
    });
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: spec }));
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(true);
    expect(result.hasCallbacks).toBe(false);
  });

  it("returns hasWebhooks false when webhooks key is empty object", async () => {
    const spec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Test" },
      paths: {},
      webhooks: {},
    });
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: spec }));
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(false);
  });

  it("returns hasWebhooks false for OpenAPI 3.0 spec without webhooks key", async () => {
    const spec = makeOpenApiJson("3.0.3", { "/users": { get: {} } });
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: spec }));
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(false);
  });

  it("returns hasCallbacks true when any operation has callbacks", async () => {
    const spec = JSON.stringify({
      openapi: "3.0.3",
      info: { title: "Test" },
      paths: {
        "/subscribe": {
          post: {
            summary: "Subscribe",
            callbacks: {
              onEvent: {
                "{$request.body#/callbackUrl}": {
                  post: { summary: "Event notification" },
                },
              },
            },
          },
        },
      },
    });
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: spec }));
    const result = await checkOpenApi("https://example.com");
    expect(result.hasCallbacks).toBe(true);
  });

  it("returns hasCallbacks false when no operations have callbacks", async () => {
    const spec = makeOpenApiJson("3.0.3", {
      "/users": { get: { summary: "List" } },
    });
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: spec }));
    const result = await checkOpenApi("https://example.com");
    expect(result.hasCallbacks).toBe(false);
  });

  it("preserves a declared callback when a 3.1 operation moves into a referenced path item", async () => {
    const subscribe = { post: { callbacks: {
      onEvent: { "{$request.body#/callbackUrl}": { post: { responses: { "200": { description: "Received" } } } } },
    }, responses: { "200": { description: "Subscribed" } } } };
    mockHttpGet.mockResolvedValue(make404());
    for (const item of [subscribe, { $ref: "#/components/pathItems/Subscribe" }]) {
      const body = JSON.stringify({ openapi: "3.1.0", info: { title: "Subscriptions", version: "1" },
        components: { pathItems: { Subscribe: subscribe } }, paths: { "/subscribe": item } });
      mockHttpGet.mockResolvedValueOnce(makeSuccess({ body }));
      expect((await checkOpenApi("https://example.com")).hasCallbacks).toBe(true);
    }
  });

  it("requires a named callback on an operation", async () => {
    const body = makeOpenApiJson("3.1.0", { "/subscribe": {
      post: { callbacks: {} }, "x-notes": { callbacks: { unused: {} } },
    } });
    mockHttpGet.mockResolvedValue(make404()).mockResolvedValueOnce(makeSuccess({ body }));
    expect((await checkOpenApi("https://example.com")).hasCallbacks).toBe(false);
  });

  it("returns both hasWebhooks and hasCallbacks true when spec has both", async () => {
    const spec = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Test" },
      paths: {
        "/subscribe": {
          post: {
            callbacks: { onEvent: {} },
          },
        },
      },
      webhooks: {
        newOrder: { post: { summary: "New order" } },
      },
    });
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(makeSuccess({ body: spec }));
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(true);
    expect(result.hasCallbacks).toBe(true);
  });

  it("detects webhooks in YAML spec via top-level webhooks key", async () => {
    const yaml = `openapi: "3.1.0"
info:
  title: Test
paths:
  /users:
    get:
      summary: List
webhooks:
  newOrder:
    post:
      summary: New order`;
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess({
        body: yaml,
        headers: { "content-type": "application/yaml" },
      }),
    );
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(true);
  });

  it("detects callbacks in YAML spec via indented callbacks key", async () => {
    const yaml = `openapi: "3.0.3"
info:
  title: Test
paths:
  /subscribe:
    post:
      summary: Subscribe
      callbacks:
        onEvent:
          '{$request.body#/callbackUrl}':
            post:
              summary: Event`;
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(
      makeSuccess({
        body: yaml,
        headers: { "content-type": "application/yaml" },
      }),
    );
    const result = await checkOpenApi("https://example.com");
    expect(result.hasCallbacks).toBe(true);
  });

  it("returns hasWebhooks false and hasCallbacks false for protected spec", async () => {
    mockHttpGet.mockResolvedValue(make404());
    mockHttpGet.mockResolvedValueOnce(make401());
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(false);
    expect(result.hasCallbacks).toBe(false);
  });

  it("returns hasWebhooks false and hasCallbacks false when no spec found", async () => {
    mockHttpGet.mockResolvedValue(make404());
    const result = await checkOpenApi("https://example.com");
    expect(result.hasWebhooks).toBe(false);
    expect(result.hasCallbacks).toBe(false);
  });
});
