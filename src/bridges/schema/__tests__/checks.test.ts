import { describe, it, expect } from "vitest";
import { collectOperations, swaggerBasePath } from "../oas-types.js";
import type { ParsedOpenApiSpec, OasOperation } from "../oas-types.js";
import { checkOperationIds } from "../operation-ids.js";
import { checkSchemaTypes } from "../schema-types.js";
import { checkErrorSchemas } from "../error-schemas.js";
import { checkRequiredFields } from "../required-fields.js";
import { checkDescriptions } from "../descriptions.js";

describe("collectOperations", () => {
  it("returns empty array for undefined spec", () => {
    expect(collectOperations(undefined)).toEqual([]);
  });

  it("returns empty array for spec with no paths", () => {
    expect(collectOperations({ paths: {} })).toEqual([]);
  });

  it("collects query operations introduced in OpenAPI 3.2", () => {
    const paths = { "/items": { query: { operationId: "queryItems" } } };
    expect(collectOperations({ openapi: "3.2.0", paths })).toEqual([["/items", "query", paths["/items"].query]]);
    expect(collectOperations({ openapi: "3.1.1", paths })).toEqual([]);
  });

  it("collects operations from paths", () => {
    const spec: ParsedOpenApiSpec = {
      paths: {
        "/users": {
          get: { operationId: "listUsers" },
          post: { operationId: "createUser" },
        },
        "/items": {
          get: { operationId: "listItems" },
        },
      },
    };
    const ops = collectOperations(spec);
    expect(ops).toHaveLength(3);
    expect(ops[0]).toEqual(["/users", "get", { operationId: "listUsers" }]);
    expect(ops[1]).toEqual(["/users", "post", { operationId: "createUser" }]);
    expect(ops[2]).toEqual(["/items", "get", { operationId: "listItems" }]);
  });

  it("ignores non-method keys like parameters", () => {
    const spec: ParsedOpenApiSpec = {
      paths: {
        "/users": {
          get: { operationId: "listUsers" },
          parameters: [{ name: "id" }],
        } as unknown as Record<string, OasOperation>,
      },
    };
    const ops = collectOperations(spec);
    expect(ops).toHaveLength(1);
  });
});

describe("checkOperationIds", () => {
  it("reports missing IDs separately from all operations sharing an ID", () => {
    const paths = { "/a": { post: { operationId: "read" }, get: {} }, "/b": { get: { operationId: "read" } } };
    expect(checkOperationIds({ paths })).toMatchObject({ status: "fail",
      detail: "0 of 3 operations have a unique operationId (1 missing, 2 share an id)",
      data: { missing: 1, shared: 2, duplicateIds: ["read"], duplicateIdsTotal: 1 } });
  });
  it("returns pass when all operations have operationId", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { get: { operationId: "listUsers" }, post: { operationId: "createUser" } } },
    };
    const result = checkOperationIds(spec);
    expect(result.id).toBe("schema_operation_ids");
    expect(result.status).toBe("pass");
  });
  it("returns fail when no operations exist", () => {
    expect(checkOperationIds({ paths: {} }).status).toBe("fail");
  });
  it("returns fail when most operations lack operationId", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/a": { get: {}, post: {}, put: {}, delete: {}, patch: {} }, "/b": { get: { operationId: "one" } } },
    };
    expect(checkOperationIds(spec).status).toBe("fail");
  });
  it("returns partial when >=80% have operationId but not all", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/a": { get: { operationId: "a" }, post: { operationId: "b" }, put: { operationId: "c" }, delete: { operationId: "d" } }, "/b": { get: {} } },
    };
    expect(checkOperationIds(spec).status).toBe("partial");
  });
  it("returns fail for undefined spec", () => {
    expect(checkOperationIds(undefined).status).toBe("fail");
  });
});

describe("swaggerBasePath", () => {
  it.each(["EXAMPLE.com", "example.com:443"])("accepts an equivalent authority %s", host => {
    expect(swaggerBasePath({ host, basePath: "/v1" }, "https://example.com")).toBe("/v1");
  });
  it.each(["user@example.com", "example.com/", "example.com:444", "example.com?", "example.com#"])("rejects %s as a same-origin host", host => {
    expect(swaggerBasePath({ host }, "https://example.com")).toBeNull();
  });
});

describe("checkSchemaTypes", () => {
  it("returns pass when inline and referenced schemas declare a type", () => {
    const spec: ParsedOpenApiSpec = {
      components: { schemas: { User: { type: "object" } } },
      paths: { "/users": { post: { requestBody: { content: { "application/json": { schema: { type: "object" } } } }, responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/User" } } } } } } } },
    };
    expect(checkSchemaTypes(spec).status).toBe("pass");
  });
  it("returns fail when no schemas found", () => {
    expect(checkSchemaTypes({ paths: { "/health": { get: { responses: { "200": {} } } } } }).status).toBe("fail");
  });
  it("returns fail for undefined spec", () => {
    expect(checkSchemaTypes(undefined).status).toBe("fail");
  });
});

describe("checkErrorSchemas", () => {
  it("returns pass when all 4xx responses have schemas", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { get: { responses: { "200": { content: { "application/json": { schema: { type: "object" } } } }, "404": { content: { "application/json": { schema: { type: "object" } } } } } } } },
    };
    expect(checkErrorSchemas(spec).status).toBe("pass");
  });
  it("returns fail when no 4xx responses defined", () => {
    expect(checkErrorSchemas({ paths: { "/health": { get: { responses: { "200": {} } } } } }).status).toBe("fail");
  });
  it("returns partial when some 4xx responses have schemas", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { get: { responses: { "400": { content: { "application/json": { schema: { type: "object" } } } }, "404": {} } } } },
    };
    expect(checkErrorSchemas(spec).status).toBe("partial");
  });
  it("returns fail for undefined spec", () => {
    expect(checkErrorSchemas(undefined).status).toBe("fail");
  });
});

it("grades a default error response when an operation has no explicit 4xx", () => {
  const typed = { content: { "application/json": { schema: { type: "object" } } } };
  const spec = { paths: { "/list": { get: { responses: { "200": {}, default: typed } } },
    "/other": { get: { responses: { "400": {}, default: typed } } } } };
  expect(checkErrorSchemas(spec)).toMatchObject({ status: "partial", data: { total4xx: 1, totalDefault: 1, defaultWithSchema: 1, withSchema: 1 } });
});

it("leaves unsupported schema compositions unmeasured across type and field checks", () => {
  const spec = { paths: { "/list": { post: { requestBody: { content: { "application/json": { schema: { allOf: [{ type: "object" }] } } } } } } } };
  for (const check of [checkSchemaTypes, checkRequiredFields, checkDescriptions]) expect(check(spec).status).toBe("error");
});

describe("checkRequiredFields", () => {
  it("returns pass when all request body schemas declare required", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { post: { requestBody: { content: { "application/json": { schema: { properties: { name: { type: "string" } }, required: ["name"] } } } } } } },
    };
    expect(checkRequiredFields(spec).status).toBe("pass");
  });
  it("is unmeasured when no request body schemas have properties", () => {
    expect(checkRequiredFields({ paths: { "/health": { get: {} } } }).status).toBe("error");
  });
  it("returns fail when no schemas declare required", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { post: { requestBody: { content: { "application/json": { schema: { properties: { name: { type: "string" } } } } } } } } },
    };
    expect(checkRequiredFields(spec).status).toBe("fail");
  });
  it("is unmeasured for undefined spec (no schemas to evaluate)", () => {
    expect(checkRequiredFields(undefined).status).toBe("error");
  });
});

describe("checkDescriptions", () => {
  it("counts a shared parameter once per path and preserves distinct overrides", () => {
    const inherited = { in: "path", name: "id", description: "Item" };
    const spec = { paths: {
      "/a/{id}": { parameters: [inherited], get: {}, patch: {},
        put: { parameters: [{ in: "path", name: "id", description: " " }] } },
      "/b/{id}": { parameters: [inherited], get: {} },
    } };
    expect(checkDescriptions(spec)).toMatchObject({ status: "partial", data: { sampled: 3, withDescription: 2 } });
  });

  it("does not walk a non-string name or description that YAML aliases share many times", () => {
    // Shaped like js-yaml output for `a1: &a1 [*s, *s]` ... `a16: &a16 [*a15, *a15]`:
    // a small document whose printed form doubles with each level.
    let reads = 0;
    let tree: unknown = new Proxy(["x"], { get(target, key, receiver) { reads++; return Reflect.get(target, key, receiver) as unknown; } });
    for (let i = 0; i < 16; i++) tree = [tree, tree];
    const spec = { paths: { "/items": { get: { parameters: [
      { in: "query", name: "q", description: tree },
      { in: "query", name: tree, description: "Text" },
    ] } } } } as unknown as ParsedOpenApiSpec;
    expect(checkDescriptions(spec)).toMatchObject({ status: "partial", data: { sampled: 2, withDescription: 1 } });
    expect(reads).toBe(0);
  });

  it("counts non-string descriptions as sampled without text and keeps distinct primitives apart", () => {
    const spec = { paths: { "/items": {
      get: { parameters: [{ in: "query", name: "a", description: 1 }, { in: "query", name: "b", description: ["x"] }] },
      put: { parameters: [{ in: "query", name: "a", description: 2 }, { in: "query", name: "b", description: ["x"] }] },
      patch: { parameters: [{ in: "query", name: "a", description: 1 }, { in: "query", name: "c", description: "Text" }] },
    } } } as unknown as ParsedOpenApiSpec;
    expect(checkDescriptions(spec)).toMatchObject({ status: "fail", data: { sampled: 4, withDescription: 1 } });
  });

  it("keys primitive names and descriptions as JSON prints them in an array and every object or array alike", () => {
    const twice = (a: object, b: object) => checkDescriptions({ paths: { "/items": {
      get: { parameters: [{ in: "query", ...a }] },
      put: { parameters: [{ in: "query", ...b }] },
    } } } as unknown as ParsedOpenApiSpec).data;
    // null, a missing value and NaN all print as null.
    expect(twice({ name: "a", description: null }, { name: "a" })).toEqual({ sampled: 1, withDescription: 0 });
    expect(twice({ name: "a", description: NaN }, { name: "a", description: null })).toEqual({ sampled: 1, withDescription: 0 });
    expect(twice({ name: "a", description: Infinity }, { name: "a" })).toEqual({ sampled: 1, withDescription: 0 });
    // A number never matches the string that spells it.
    expect(twice({ name: 1, description: "Text" }, { name: "1", description: "Text" })).toEqual({ sampled: 2, withDescription: 2 });
    expect(twice({ name: true, description: "Text" }, { name: "true", description: "Text" })).toEqual({ sampled: 2, withDescription: 2 });
    expect(twice({ name: "a", description: 1 }, { name: "a", description: "1" })).toEqual({ sampled: 2, withDescription: 1 });
    // Objects and arrays share one key, so they are never printed.
    expect(twice({ name: [], description: "Text" }, { name: {}, description: "Text" })).toEqual({ sampled: 1, withDescription: 1 });
    expect(twice({ name: "a", description: ["x"] }, { name: "a", description: { y: 1 } })).toEqual({ sampled: 1, withDescription: 0 });
  });

  it("counts parameters whose names are distinct objects once when their descriptions match", () => {
    // Pristine printed each name and counted these 5 parameters as 4 of 5. Such
    // a spec is invalid, and one shared key keeps the work independent of the
    // size of the value, at the cost of this lower count.
    const spec = { paths: { "/items": { get: { parameters: [
      { in: "query", name: { a: 1 }, description: "Same" }, { in: "query", name: { b: 1 }, description: "Same" },
      { in: "query", name: { c: 1 }, description: "Same" }, { in: "query", name: { d: 1 }, description: "Same" },
      { in: "query", name: "e" },
    ] } } } } as unknown as ParsedOpenApiSpec;
    expect(checkDescriptions(spec)).toMatchObject({ status: "partial", data: { sampled: 2, withDescription: 1 } });
  });

  it("returns pass when >=80% of sampled fields have descriptions", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { get: { parameters: [{ name: "id", in: "path", description: "User ID" }, { name: "limit", in: "query", description: "Page size" }] } } },
    };
    expect(checkDescriptions(spec).status).toBe("pass");
  });
  it("is unmeasured when no parameters or properties to evaluate", () => {
    expect(checkDescriptions({ paths: { "/health": { get: {} } } }).status).toBe("error");
  });
  it("returns fail when <40% have descriptions", () => {
    const spec: ParsedOpenApiSpec = {
      paths: { "/users": { get: { parameters: [{ name: "id", in: "path" }, { name: "limit", in: "query" }, { name: "offset", in: "query" }, { name: "sort", in: "query" }, { name: "filter", in: "query" }] } } },
    };
    expect(checkDescriptions(spec).status).toBe("fail");
  });
  it("is unmeasured for undefined spec (no fields to evaluate)", () => {
    expect(checkDescriptions(undefined).status).toBe("error");
  });
});

it("counts an explicit type on a composed schema without attributing composed fields", () => {
  const spec = { paths: { "/list": { post: { requestBody: { content: { "application/json": {
    schema: { type: "object", allOf: [{ type: "object" }] },
  } } } } } } };
  expect(checkSchemaTypes(spec).status).toBe("pass");
  expect(checkRequiredFields(spec).status).toBe("error");
  expect(checkDescriptions(spec).status).toBe("error");
});
