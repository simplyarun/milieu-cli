import { describe, expect, it } from "vitest";
import { readOpenApiDocument } from "../openapi-document.js";

describe("OpenAPI document reader", () => {
  it("returns the same contract for JSON and YAML and respects the YAML hint", () => {
    const spec = { openapi: "3.1.0", paths: {} };
    const yaml = "openapi: 3.1.0\npaths: {}";
    expect(readOpenApiDocument(yaml, false)).toBeNull();
    for (const body of [JSON.stringify(spec), yaml]) {
      const document = readOpenApiDocument(body, true);
      if (!document || typeof document === "symbol") throw new Error("Expected a readable spec");
      expect(document.spec).toEqual(spec);
      expect(JSON.parse(document.text)).toEqual(spec);
    }
  });

  it("distinguishes unrelated JSON from an over-depth contract", () => {
    expect(readOpenApiDocument('{"title":"openapi"}', false)).toBeNull();
    const nested = "[".repeat(110) + "]".repeat(110);
    expect(typeof readOpenApiDocument(`{"openapi":"3.0.0","x-data":${nested}}`, false)).toBe("symbol");
  });
});
