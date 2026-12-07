import { describe, it, expect } from "vitest";
import type { ParsedOpenApiSpec } from "../oas-types.js";
import { SchemaWorkBudget } from "../schema-sources.js";
import { runSchemaBridge } from "../index.js";
import type { ScanContext } from "../../../core/types.js";

function makeCtx(openApiSpec?: unknown): ScanContext {
  return {
    url: "https://example.com", domain: "example.com", baseUrl: "https://example.com",
    options: { timeout: 5000 },
    shared: { openApiDetected: openApiSpec != null, openApiSpec: openApiSpec as ParsedOpenApiSpec ?? null },
  };
}

const FULL_SPEC = {
  openapi: "3.1.0",
  info: { title: "Test API", version: "1.0.0" },
  paths: {
    "/users": {
      get: {
        operationId: "listUsers", description: "List all users",
        parameters: [{ name: "limit", in: "query", description: "Page size" }],
        responses: {
          "200": { content: { "application/json": { schema: { type: "array" } } } },
          "400": { content: { "application/json": { schema: { type: "object" } } } },
        },
      },
      post: {
        operationId: "createUser", description: "Create a user",
        requestBody: {
          content: { "application/json": { schema: { type: "object", properties: { name: { type: "string", description: "User name" } }, required: ["name"] } } },
        },
        responses: {
          "201": { content: { "application/json": { schema: { $ref: "#/components/schemas/User" } } } },
          "422": { content: { "application/json": { schema: { type: "object" } } } },
        },
      },
    },
  },
};

describe("runSchemaBridge", () => {
  it("resolves inherited Swagger parameters once per operation within a shared inspection budget", async () => {
    const params = Array.from({ length: 6 }, (_, i) => ({ name: "filter" + i, in: "query", description: "Filter" }));
    const pathItem = { parameters: params.map(({ name }) => ({ $ref: "#/parameters/" + name })),
      get: {}, post: {}, put: {}, patch: {}, delete: {} };
    const swagger = { swagger: "2.0", paths: { "/items": pathItem, "/groups": pathItem },
      parameters: Object.fromEntries(params.map(param => [param.name, param])) };
    const result = await runSchemaBridge(makeCtx(swagger), new SchemaWorkBudget(650));
    expect(result.status).toBe("evaluated");
    expect(result.checks.find(c => c.id === "schema_descriptions")?.data).toEqual({ sampled: 12, withDescription: 12 });
  });
  it("withholds the entire score when shared schema inspection exhausts its budget", async () => {
    const limited = await runSchemaBridge(makeCtx(FULL_SPEC), new SchemaWorkBudget(12));
    expect(limited).toMatchObject({ status: "not_evaluated", score: null, checks: [], message: "OpenAPI inspection exceeded its work limit" });
    const fresh = await runSchemaBridge(makeCtx(FULL_SPEC));
    expect(fresh.status).toBe("evaluated");
  });

  it("returns BridgeResult with id 4, name Schema, status evaluated", async () => {
    const result = await runSchemaBridge(makeCtx(FULL_SPEC));
    expect(result.id).toBe(4);
    expect(result.name).toBe("Schema");
    expect(result.status).toBe("evaluated");
  });

  it("returns 5 checks in correct order", async () => {
    const result = await runSchemaBridge(makeCtx(FULL_SPEC));
    expect(result.checks).toHaveLength(5);
    expect(result.checks.map((c) => c.id)).toEqual([
      "schema_operation_ids", "schema_types_defined", "schema_error_responses",
      "schema_required_fields", "schema_descriptions",
    ]);
  });

  it("grades remaining fields when a remote spec has malformed parameters or properties", async () => {
    const spec = { paths: {
      "/users": { get: { parameters: {} }, post: {
        parameters: [null, { in: "query", description: "Name filter" }],
        requestBody: { content: { "application/json": { schema: { properties: { name: null } } } } },
      } },
    } };
    const result = await runSchemaBridge(makeCtx(spec));
    expect(result.checks.find(c => c.id === "schema_descriptions")?.data).toEqual({ sampled: 2, withDescription: 1 });
  });

  it("returns high score for well-formed spec", async () => {
    const result = await runSchemaBridge(makeCtx(FULL_SPEC));
    expect(result.score).toBeGreaterThanOrEqual(80);
    expect(result.scoreLabel).toBe("pass");
  });

  it("scores 0 over a fixed 5-check denominator with nuanced no-spec messages", async () => {
    // Fixed denominator keeps scoring monotone: an unanswerable schema is a
    // failure of the milieu, not "not applicable", so no-spec = 0 (not null).
    const result = await runSchemaBridge(makeCtx(null));
    expect(result.score).toBe(0);
    expect(result.scoreLabel).toBe("fail");
    expect(result.checks).toHaveLength(5);
    for (const check of result.checks) {
      expect(check.status).toBe("fail");
      expect(check.detail).toBeDefined();
      expect(check.detail!.length).toBeGreaterThan(20);
    }
    // Verify messages are unique per check
    const details = result.checks.map((c) => c.detail);
    expect(new Set(details).size).toBe(5);
  });

  it("returns numeric score and durationMs", async () => {
    const result = await runSchemaBridge(makeCtx(FULL_SPEC));
    expect(typeof result.score).toBe("number");
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
    expect(typeof result.durationMs).toBe("number");
  });
});
