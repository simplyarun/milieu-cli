import { describe, it, expect } from "vitest";
import type { ContentSource } from "../../../core/types.js";
import { checkApiPresence } from "../api-presence.js";

/** Helper to wrap a single content string into a ContentSource array */
function sources(content: string, source = "homepage"): ContentSource[] {
  return [{ content, source }];
}

describe("checkApiPresence", () => {
  it("returns id 'api_presence' and label 'API Presence'", () => {
    const result = checkApiPresence(false, [], {});
    expect(result.id).toBe("api_presence");
    expect(result.label).toBe("API Presence");
  });

  it("returns pass when OpenAPI detected by Bridge 2", () => {
    const result = checkApiPresence(true, [], {});
    expect(result.status).toBe("pass");
    expect(result.data?.signals).toContain("OpenAPI spec");
  });

  it("returns pass when x-ratelimit-limit header present", () => {
    const result = checkApiPresence(false, [], {
      "x-ratelimit-limit": "100",
    });
    expect(result.status).toBe("pass");
    expect(result.detail).toContain("API headers");
  });

  it("ignores the generic x-request-id header", () => {
    const result = checkApiPresence(false, [], { "x-request-id": "abc" });
    expect(result.status).toBe("fail");
  });

  it("returns pass when HTML contains /api/ links", () => {
    const html = '<a href="/api/v1/users">API</a>';
    const result = checkApiPresence(false, sources(html), {});
    expect(result.status).toBe("pass");
    expect(result.data?.apiLinks).toBeTruthy();
  });

  it("returns fail when link does not contain /api/ pattern", () => {
    const html = '<a href="/about">About</a>';
    const result = checkApiPresence(false, sources(html), {});
    expect(result.status).toBe("fail");
  });

  it("returns fail with detail when no signals found", () => {
    const result = checkApiPresence(false, [], {});
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("No API presence signals detected");
  });

  it("does NOT match /developer/ links", () => {
    const html = '<a href="/developer/getting-started">Docs</a>';
    const result = checkApiPresence(false, sources(html), {});
    expect(result.status).toBe("fail");
  });

  // --- Markdown API link tests ---

  it("returns pass when Markdown contains /api/ link", () => {
    const md = "Check out [API Reference](/api/v2/docs) for details.";
    const result = checkApiPresence(false, sources(md), {});
    expect(result.status).toBe("pass");
    expect(result.data?.apiLinks).toContain("/api/v2/docs");
  });

  // --- Empty sources with OpenAPI ---

  it("returns pass with empty sources when OpenAPI detected", () => {
    const result = checkApiPresence(true, [], {});
    expect(result.status).toBe("pass");
    expect(result.data?.signals).toContain("OpenAPI spec");
  });

  // --- Empty sources with no signals ---

  it("returns fail with empty sources and no other signals", () => {
    const result = checkApiPresence(false, [], {});
    expect(result.status).toBe("fail");
  });
});

it("uses parsed anchors and limits API links to related sites and first path segments", () => {
  const html = '<!-- <a href=/api> --><a href="/blog/api-design">Article</a><a href="https://outside.com/api">External</a>';
  expect(checkApiPresence(false, sources(html), {}, false, "https://example.com").status).toBe("fail");
});

it("records the origin of an API link on a homepage that landed on another site", () => {
  const body = sources('<a href="/api/v1/status">Status</a>');
  const read = (landed: string) => checkApiPresence(false, body, {}, false, landed, "http://example.com").data?.apiLinks;
  expect(read("https://www.example.com")).toEqual(["/api/v1/status"]);
  expect(read("https://product.example.org")).toEqual(["https://product.example.org/api/v1/status"]);
});

it("keeps a real API link in a large rendered article", () => {
  const sections = Array.from({ length: 2500 }, (_, i) => `<section><p>Reference entry ${i}</p><a href="/examples/${i}">Example</a></section>`);
  const report = checkApiPresence(false, sources(sections.join("") + '<a href="/api/v2">API</a>'), {});
  expect(report.data?.apiLinks).toEqual(["/api/v2"]);
});

it("stores a bounded sample of API links with the total and passes on any of them", () => {
  const long = "/api/" + "a".repeat(3000);
  const html = Array.from({ length: 150 }, (_, i) => `<a href="/api/op${i}">Op</a>`).join("") + `<a href="${long}">Long</a>`;
  const report = checkApiPresence(false, sources(html), {});
  expect(report.data).toMatchObject({ apiLinksTotal: 151, apiLinksTruncated: true });
  expect(report.data?.apiLinks).toEqual(Array.from({ length: 100 }, (_, i) => `/api/op${i}`));
  const only = checkApiPresence(false, sources(`<a href="${long}">Long</a>`), {});
  expect(only).toMatchObject({ status: "pass", data: { signals: ["API links found"], apiLinks: [], apiLinksTotal: 1, apiLinksTruncated: true } });
  const ordinary = checkApiPresence(false, sources('<a href="/api/v1">API</a>'), {});
  expect(ordinary.data).toMatchObject({ apiLinks: ["/api/v1"], apiLinksTotal: 1 });
  expect(ordinary.data).not.toHaveProperty("apiLinksTruncated");
});

it("stops reading links once those it holds reach the size of a homepage's inventory", () => {
  // A relative Markdown link under a long page URL records that URL's length: 20,000 of them once held 160 MB.
  const url = "https://example.com/api/" + "b".repeat(8000) + "/llms.txt";
  const content = "# Docs\n\n" + Array.from({ length: 5000 }, (_, i) => `- [Page ${i}](p${String(i).padStart(4, "0")})`).join("\n");
  const report = checkApiPresence(false, [{ content, source: "llms.txt", markdown: true, url }], {}, false, "https://example.com");
  // Each path is 8,011 characters and is counted with 64 bytes of its own; 16 MiB holds 2,077.
  expect(report).toMatchObject({ status: "pass", data: { signals: ["API links found"], apiLinks: [], apiLinksTotal: 2077, apiLinksTruncated: true } });
});
