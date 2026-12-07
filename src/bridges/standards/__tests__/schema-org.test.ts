import { describe, it, expect } from "vitest";
import { checkSchemaOrg } from "../schema-org.js";
import { checkJsonLd } from "../json-ld.js";

function makeJsonLdCheck(status: "pass" | "fail", blocks: Array<{ type: string | string[]; context: unknown }> = []) {
  const nodes = blocks.map(block => ({ "@type": block.type, "@context": block.context }));
  return checkJsonLd(status === "pass" ? `<script type="application/ld+json">${JSON.stringify(nodes)}</script>` : "");
}

describe("checkSchemaOrg", () => {
  it("returns Check with id 'schema_org' and label 'Schema.org Markup'", () => {
    const jsonLdCheck = makeJsonLdCheck("fail");
    const result = checkSchemaOrg("", jsonLdCheck);
    expect(result.id).toBe("schema_org");
    expect(result.label).toBe("Schema.org Markup");
  });

  it("returns pass with source json-ld when JSON-LD has schema.org @context", () => {
    const jsonLdCheck = makeJsonLdCheck("pass", [
      { type: "Organization", context: "https://schema.org" },
    ]);
    const result = checkSchemaOrg("", jsonLdCheck);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("Schema.org types found via JSON-LD: Organization");
    const data = result.data as { types: string[]; sources: string[] };
    expect(data.sources).toContain("json-ld");
  });

  it("returns pass with source microdata when HTML has Microdata itemtype", () => {
    const html = `<div itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Test</span></div>`;
    const jsonLdCheck = makeJsonLdCheck("fail");
    const result = checkSchemaOrg(html, jsonLdCheck);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("Schema.org types found via Microdata: Organization");
    const data = result.data as { types: string[]; sources: string[] };
    expect(data.sources).toContain("microdata");
  });

  it("returns pass with both sources when JSON-LD and Microdata present", () => {
    const html = `<div itemscope itemtype="https://schema.org/Product"><span>P</span></div>`;
    const jsonLdCheck = makeJsonLdCheck("pass", [
      { type: "Organization", context: "https://schema.org" },
    ]);
    const result = checkSchemaOrg(html, jsonLdCheck);
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("JSON-LD and Microdata");
    const data = result.data as { types: string[]; sources: string[] };
    expect(data.sources).toEqual(["json-ld", "microdata"]);
  });

  it("matches the context host rather than names elsewhere in a URL", () => {
    const check = makeJsonLdCheck("pass", [{ type: "Organization", context: "https://example.org/schema.org" }]);
    expect(checkSchemaOrg("", check).status).toBe("fail");
  });

  it("returns fail when JSON-LD has non-schema.org @context", () => {
    const jsonLdCheck = makeJsonLdCheck("pass", [
      { type: "Thing", context: "https://example.org/vocab" },
    ]);
    const result = checkSchemaOrg("", jsonLdCheck);
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("No Schema.org markup found");
  });

  it("returns fail when no Schema.org signals at all", () => {
    const html = `<html><body><p>Plain page</p></body></html>`;
    const jsonLdCheck = makeJsonLdCheck("fail");
    const result = checkSchemaOrg(html, jsonLdCheck);
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("No Schema.org markup found");
  });

  it("detects Microdata with http:// (not https://) schema.org URL", () => {
    const html = `<div itemscope itemtype="http://schema.org/Person"><span>Name</span></div>`;
    const jsonLdCheck = makeJsonLdCheck("fail");
    const result = checkSchemaOrg(html, jsonLdCheck);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("Schema.org types found via Microdata: Person");
  });

  it("deduplicates types from JSON-LD and Microdata", () => {
    const html = `<div itemscope itemtype="https://schema.org/Organization"><span>Org</span></div>`;
    const jsonLdCheck = makeJsonLdCheck("pass", [
      { type: "Organization", context: "https://schema.org" },
    ]);
    const result = checkSchemaOrg(html, jsonLdCheck);
    expect(result.status).toBe("pass");
    const data = result.data as { types: string[] };
    // Organization should appear only once despite being in both sources
    expect(data.types.filter((t: string) => t === "Organization")).toHaveLength(1);
  });

  it("handles JSON-LD @context as array containing schema.org", () => {
    const jsonLdCheck = makeJsonLdCheck("pass", [
      { type: "Organization", context: ["https://schema.org", "https://example.org/vocab"] },
    ]);
    const result = checkSchemaOrg("", jsonLdCheck);
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("Organization");
  });

  it.each([
    [{ "@language": "en" }, "pass"],
    [null, "fail"],
    [{ "@vocab": null }, "fail"],
    [[{ "@vocab": null }, { "@language": "en" }], "fail"],
    [["https://schema.org", null], "fail"],
  ])("inherits a graph vocabulary unless the local context resets it: %j", (context, status) => {
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@context": "https://schema.org", "@graph": [{ "@context": context, "@type": "Organization" }],
    })}</script>`;
    expect(checkSchemaOrg(html, checkJsonLd(html)).status).toBe(status);
  });

  it("recognizes www contexts and records names from absolute type IRIs irrespective of context", () => {
    const check = makeJsonLdCheck("pass", [
      { type: "Book", context: "https://www.schema.org" },
      { type: ["https://schema.org/Product", "https://schema.org/Noise?x"], context: null },
      { type: ["https://schema.org/Person", "https://example.org/Noise"], context: "https://schema.org" },
    ]);
    expect(checkSchemaOrg("", check).data?.types).toEqual(["Book", "Product", "Person"]);
  });

  it("reads whitespace-separated Microdata URLs from actual elements", () => {
    const html = `<!-- <i itemtype="https://schema.org/Ignore"></i> -->
      <div itemtype="https://example.org/Noise https://schema.org/Person https://schema.org/Author"></div>`;
    expect(checkSchemaOrg(html, makeJsonLdCheck("fail")).data?.types).toEqual(["Person", "Author"]);
  });

  it("finds Schema.org in later graph nodes after the diagnostic sample is full", () => {
    const graph = Array.from({ length: 40 }, (_, i) => ({ "@type": "Item" + i }));
    const html = `<script type="application/ld+json">${JSON.stringify({
      "@context": { "@vocab": "https://example.org/", label: "https://example.org/label" },
      "@graph": [...graph, { "@context": "https://schema.org", "@type": "Product" }],
    })}</script>`;
    const check = checkJsonLd(html);
    expect(check.data).toMatchObject({ blockCount: 41, truncated: true });
    expect(check.data?.blocks).toHaveLength(32);
    expect(check.data?.blocks[0].context).toEqual({ "@vocab": "https://example.org/" });
    expect(checkSchemaOrg(html, check)).toMatchObject({ status: "pass", data: { types: ["Product"] } });
  });

  it("is unmeasured when the only JSON-LD block was too large to inspect", () => {
    const dense = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","x":[${"{},".repeat(250_000)}{}]}</script>`;
    // The block may hold the types.
    expect(checkSchemaOrg(dense, checkJsonLd(dense))).toMatchObject({ status: "error", detail: "JSON-LD block too large to inspect" });
    const microdata = '<div itemscope itemtype="https://schema.org/Organization"></div>' + dense;
    expect(checkSchemaOrg(microdata, checkJsonLd(microdata))).toMatchObject({ status: "pass", data: { types: ["Organization"], sources: ["microdata"] } });
  });

  it("integrates with real checkJsonLd output", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Test"}</script>
      </head><body></body></html>
    `;
    const jsonLdCheck = checkJsonLd(html);
    const result = checkSchemaOrg(html, jsonLdCheck);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("Schema.org types found via JSON-LD: WebSite");
  });
});
