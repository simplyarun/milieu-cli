import { describe, it, expect, vi } from "vitest";
import { checkJsonLd } from "../json-ld.js";

describe("checkJsonLd", () => {
  it("returns Check with id 'json_ld' and label 'JSON-LD Structured Data'", () => {
    const result = checkJsonLd("");
    expect(result.id).toBe("json_ld");
    expect(result.label).toBe("JSON-LD Structured Data");
  });

  it("returns pass with 1 JSON-LD block containing @type Organization", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Organization","name":"Example"}
        </script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("1 JSON-LD block found: Organization");
    expect(result.data).toBeDefined();
    const data = result.data as { blocks: Array<{ type: string | string[]; context: unknown }> };
    expect(data.blocks).toHaveLength(1);
    expect(data.blocks[0].type).toBe("Organization");
  });

  it("returns pass with 3 JSON-LD blocks listing all types", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{"@type":"Organization","@context":"https://schema.org"}</script>
        <script type="application/ld+json">{"@type":"WebSite","@context":"https://schema.org"}</script>
        <script type="application/ld+json">{"@type":"BreadcrumbList","@context":"https://schema.org"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("3 JSON-LD blocks found: Organization, WebSite, BreadcrumbList");
  });

  it("extracts each object from a JSON-LD array", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          [
            {"@type":"Organization","@context":"https://schema.org","name":"Org"},
            {"@type":"WebSite","@context":"https://schema.org","name":"Site"}
          ]
        </script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("2 JSON-LD blocks found: Organization, WebSite");
    const data = result.data as { blocks: Array<{ type: string | string[]; context: unknown }> };
    expect(data.blocks).toHaveLength(2);
  });

  it("returns fail when no JSON-LD blocks in HTML", () => {
    const html = `<html><head><title>No LD</title></head><body><p>Hello</p></body></html>`;
    const result = checkJsonLd(html);
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("No JSON-LD structured data found");
  });

  it("skips JSON-LD blocks with invalid JSON", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{ not valid json }</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("fail");
  });

  it("ignores non-string types in JSON-LD", () => {
    const html = '<script type="application/ld+json">{"@type":[{}]}</script>';
    expect(checkJsonLd(html).status).toBe("fail");
  });

  it("skips JSON-LD blocks missing @type", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{"@context":"https://schema.org","name":"No Type"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("fail");
  });

  it("returns fail for empty string input", () => {
    const result = checkJsonLd("");
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("No JSON-LD structured data found");
  });

  it("returns blocks array in data field", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{"@type":"Product","@context":"https://schema.org"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    const data = result.data as { blocks: Array<{ type: string | string[]; context: unknown }> };
    expect(data.blocks).toHaveLength(1);
    expect(data.blocks[0]).toEqual({
      type: "Product",
      context: "https://schema.org",
    });
  });

  it("handles @type as array of strings", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{"@type":["Organization","LocalBusiness"],"@context":"https://schema.org"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("1 JSON-LD block found: Organization, LocalBusiness");
  });

  it("handles single quotes around application/ld+json", () => {
    const html = `
      <html><head>
        <script type='application/ld+json'>{"@type":"Organization","@context":"https://schema.org"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
  });

  it("inherits the active context in @graph nodes", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@graph":[{"@type":"WebSite"},{"@type":"Organization"}]}
        </script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.data?.blocks).toEqual([
      { context: "https://schema.org", type: "WebSite" },
      { context: "https://schema.org", type: "Organization" },
    ]);
  });

  it("reads real script elements with MIME parameters and skips commented markup", () => {
    const html = `<!-- <script type=application/ld+json>{"@type":"Ignore"}</script> -->
      <script nonce=x type="application/LD+json; charset=utf-8">\uFEFF{"@type":"WebSite"}</script>`;
    expect(checkJsonLd(html).data?.blocks).toEqual([{ type: "WebSite", context: null }]);
  });

  it("handles whitespace and newlines inside script tag", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">

          {
            "@context": "https://schema.org",
            "@type": "Organization",
            "name": "Test"
          }

        </script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("1 JSON-LD block found: Organization");
  });

  it("handles multiple script tags with mixed valid and invalid JSON", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">{"@type":"Product","@context":"https://schema.org"}</script>
        <script type="application/ld+json">{ not valid json at all</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("1 JSON-LD block found: Product");
  });

  it("handles @context as object with @vocab", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {"@context":{"@vocab":"https://schema.org/"},"@type":"Product"}
        </script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    const data = result.data as { blocks: Array<{ type: string | string[]; context: unknown }> };
    expect(data.blocks[0].context).toEqual({ "@vocab": "https://schema.org/" });
  });

  it("ignores script tags without type attribute", () => {
    const html = `
      <html><head>
        <script>{"@type":"Thing","@context":"https://schema.org"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("fail");
  });

  it("ignores script tags with wrong type", () => {
    const html = `
      <html><head>
        <script type="application/json">{"@type":"Thing","@context":"https://schema.org"}</script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("fail");
  });

  it("handles deeply nested properties with @type at top level", () => {
    const html = `
      <html><head>
        <script type="application/ld+json">
          {"@context":"https://schema.org","@type":"Organization","address":{"@type":"PostalAddress","streetAddress":"123 Main St","addressLocality":"City","addressRegion":"ST","postalCode":"12345"}}
        </script>
      </head><body></body></html>
    `;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("1 JSON-LD block found: Organization");
  });

  it("parses no block that opens more than 250,000 objects and arrays, and reports what it could not inspect", () => {
    const dense = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","x":[${"{},".repeat(250_000)}{}]}</script>`;
    const parse = vi.spyOn(JSON, "parse");
    try {
      // The block may hold the only types on the page.
      expect(checkJsonLd(dense)).toMatchObject({ status: "error", detail: "JSON-LD block too large to inspect", data: { blockCount: 0, oversized: true } });
      // Beside a block that was read, the types found are a sample.
      const read = '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization"}</script>';
      expect(checkJsonLd(read + dense)).toMatchObject({ status: "pass", detail: "1 JSON-LD block found: Organization (sample)",
        data: { blockCount: 1, truncated: true, oversized: true } });
      expect(parse.mock.calls.filter(([text]) => typeof text === "string" && text.length > 100_000)).toEqual([]);
    } finally {
      parse.mockRestore();
    }
  });

  it("handles many JSON-LD blocks (10+)", () => {
    const types = [
      "Organization", "WebSite", "Product", "Person", "Event",
      "Article", "LocalBusiness", "Recipe", "FAQ", "BreadcrumbList",
    ];
    const scripts = types
      .map((t) => `<script type="application/ld+json">{"@context":"https://schema.org","@type":"${t}"}</script>`)
      .join("\n        ");
    const html = `<html><head>${scripts}</head><body></body></html>`;
    const result = checkJsonLd(html);
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("10 JSON-LD blocks found:");
    const data = result.data as { blocks: Array<{ type: string | string[]; context: unknown }> };
    expect(data.blocks).toHaveLength(10);
  });
});
