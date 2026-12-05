import { describe, it, expect } from "vitest";
import type { ContentSource } from "../../../core/types.js";
import { checkSdkReferences } from "../sdk-references.js";
import { htmlLinks, readDocument } from "../published-routes.js";

/** Helper to wrap a single content string into a ContentSource array */
function sources(content: string, source = "homepage"): ContentSource[] {
  return [{ content, source }];
}

describe("checkSdkReferences", () => {
  it("returns id 'sdk_references' and label 'SDK/Package References'", () => {
    const result = checkSdkReferences(sources("No packages here"));
    expect(result.id).toBe("sdk_references");
    expect(result.label).toBe("SDK/Package References");
  });

  it("returns pass with npm when npmjs.com URL found", () => {
    const html = '<a href="https://npmjs.com/package/my-sdk">npm</a>';
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("npm");
  });

  it("returns pass with PyPI when pip install found", () => {
    const html = "<code>pip install my-package</code>";
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("PyPI");
  });

  it("returns pass with PyPI when pypi.org URL found", () => {
    const html = "Visit https://pypi.org/project/my-lib/ for details";
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("PyPI");
  });

  it("returns pass with Go when pkg.go.dev URL found", () => {
    const html = '<a href="https://pkg.go.dev/my-mod">Go</a>';
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Go");
  });

  it("returns pass with RubyGems when rubygems.org URL found", () => {
    const html = '<a href="https://rubygems.org/gems/my-gem">gem</a>';
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("RubyGems");
  });

  it("returns pass with NuGet when nuget.org URL found", () => {
    const html = '<a href="https://nuget.org/packages/my-pkg">NuGet</a>';
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("NuGet");
  });

  it("returns pass with Maven when a Maven artifact URL is found", () => {
    const html = "See https://mvnrepository.com/artifact/org.example/client for Java libs";
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Maven");
  });

  it("returns pass with NuGet when dotnet add package found", () => {
    const html = "dotnet add package MyLib";
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("NuGet");
  });

  it("returns pass with Go when go get found", () => {
    const html = "go get github.com/my/mod";
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Go");
  });

  it("returns pass with RubyGems when gem install found", () => {
    const html = "gem install my-gem";
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("RubyGems");
  });

  it("returns fail when no packages found", () => {
    const result = checkSdkReferences(sources("No packages here"));
    expect(result.status).toBe("fail");
  });

  it("returns multiple registries deduplicated", () => {
    const html =
      '<a href="https://npmjs.com/package/my-sdk">npm</a> ' +
      "npm install my-sdk " +
      '<a href="https://pypi.org/project/my-lib/">PyPI</a>';
    const result = checkSdkReferences(sources(html));
    expect(result.status).toBe("pass");
    const registries = result.data?.registries as string[];
    expect(registries).toContain("npm");
    expect(registries).toContain("PyPI");
    // npm should not be duplicated
    expect(registries.filter((r) => r === "npm")).toHaveLength(1);
  });

  // --- Multi-source tests ---

  it("detects registries across multiple content sources", () => {
    const result = checkSdkReferences([
      { content: '<a href="https://npmjs.com/package/my-sdk">npm</a>', source: "homepage" },
      { content: "pip install my-lib", source: "llms.txt" },
    ]);
    expect(result.status).toBe("pass");
    const registries = result.data?.registries as string[];
    expect(registries).toContain("npm");
    expect(registries).toContain("PyPI");
  });

  it("includes source attribution in detail", () => {
    const result = checkSdkReferences([
      { content: '<a href="https://npmjs.com/package/my-sdk">npm</a>', source: "homepage" },
      { content: "pip install my-lib", source: "llms.txt" },
    ]);
    expect(result.detail).toContain("in homepage, llms.txt");
    expect(result.data?.sources).toEqual(["homepage", "llms.txt"]);
  });

  it("deduplicates registries across sources", () => {
    const result = checkSdkReferences([
      { content: '<a href="https://npmjs.com/package/my-sdk">npm</a>', source: "homepage" },
      { content: "npm install my-sdk", source: "llms.txt" },
    ]);
    expect(result.status).toBe("pass");
    const registries = result.data?.registries as string[];
    expect(registries.filter((r) => r === "npm")).toHaveLength(1);
  });

  it("returns fail for empty sources array", () => {
    const result = checkSdkReferences([]);
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("No SDK/package references found");
  });

  // --- New registry pattern tests ---

  it("detects jsdelivr CDN as npm (CDN)", () => {
    const result = checkSdkReferences(sources("https://cdn.jsdelivr.net/npm/my-lib@1.0/dist/lib.js"));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("npm (CDN)");
  });

  it("detects unpkg CDN as npm (CDN)", () => {
    const result = checkSdkReferences(sources("https://unpkg.com/my-lib@1.0/dist/lib.js"));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("npm (CDN)");
  });

  it("detects Packagist URL", () => {
    const result = checkSdkReferences(sources("https://packagist.org/packages/vendor/my-lib"));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Packagist");
  });

  it("detects composer require as Packagist", () => {
    const result = checkSdkReferences(sources("composer require vendor/my-lib"));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Packagist");
  });

  it("detects Crates.io URL", () => {
    const result = checkSdkReferences(sources("https://crates.io/crates/my-crate"));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Crates.io");
  });

  it("detects cargo add as Crates.io", () => {
    const result = checkSdkReferences(sources("cargo add my-crate"));
    expect(result.status).toBe("pass");
    expect(result.data?.registries).toContain("Crates.io");
  });

  it("retains individual registry links and strips queries and fragments without treating commands as links", () => {
    const html = [
      '<a href="https://www.npmjs.com/package/@Example/One?tracking=SECRET#readme">One</a>',
      '<a href="https://www.npmjs.com/package/@Example/Two">Two</a>',
      '<a href="https://cdn.jsdelivr.net/npm/another@1/dist.js">CDN</a>',
      '<script>let link = \'<a href="https://pypi.org/project/phantom/">lost</a>\'</script>',
      '<a href="https://name:SECRET@npmjs.com/package/private">Credentials</a>',
      '<a href="https://outside.example/npmjs.com/package/fake">Other host</a>',
      '<a href="https://search.maven.org.example/artifact/example/fake">Other host</a>',
      '<a href="https://pkg.go.dev/search?q=SECRET">Search</a>',
      "npm install command-only",
    ].join("");
    const result = checkSdkReferences(sources(html));
    expect(result.data?.packageLinks).toEqual([
      "https://cdn.jsdelivr.net/npm/another@1/dist.js",
      "https://www.npmjs.com/package/@Example/One", "https://www.npmjs.com/package/@Example/Two",
    ]);
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(checkSdkReferences(sources("npm install command-only")).data?.packageLinks).toEqual([]);
  });
});

it("stores a bounded sample of package links and marks a cut inventory incomplete", () => {
  const url = "https://example.com/";
  const body = Array.from({ length: 150 }, (_, i) => `<a href="https://www.npmjs.com/package/p${String(i).padStart(3, "0")}">p</a>`).join("") +
    `<a href="https://www.npmjs.com/package/${"z".repeat(3000)}">long</a>`;
  const homepage = { ok: true as const, url, status: 200, headers: { "content-type": "text/html" }, body, redirects: [], durationMs: 1 };
  const result = checkSdkReferences(sources(body), { homepage, docs: { homeLinks: htmlLinks(body, url), docs: [] } });
  expect(result).toMatchObject({ status: "pass", data: { packageLinksTotal: 151, packageLinksTruncated: true,
    packageLinksComplete: false, packageLinkPages: [url] } });
  expect(result.data?.packageLinks).toEqual(Array.from({ length: 100 }, (_, i) => `https://www.npmjs.com/package/p${String(i).padStart(3, "0")}`));
  const one = '<a href="https://www.npmjs.com/package/one">one</a>';
  const ordinary = checkSdkReferences(sources(one), { homepage: { ...homepage, body: one }, docs: { homeLinks: htmlLinks(one, url), docs: [] } });
  expect(ordinary.data).toMatchObject({ packageLinks: ["https://www.npmjs.com/package/one"], packageLinksTotal: 1, packageLinksComplete: true });
  expect(ordinary.data).not.toHaveProperty("packageLinksTruncated");
});

it("marks the package links incomplete when a page's link inventory left links out", () => {
  const url = "https://example.com/";
  const body = `<base href="https://example.com/${"b".repeat(8000)}/">` + Array.from({ length: 300 }, (_, i) => `<a href="p${i}">p</a>`).join("");
  const homepage = { ok: true as const, url, status: 200, headers: { "content-type": "text/html" }, body, redirects: [], durationMs: 1 };
  const homeDocument = readDocument(body, url);
  expect(homeDocument.linksCut).toBe(true);
  // A registry link could be among the links left out.
  expect(checkSdkReferences(sources(body), { homepage, docs: { homeLinks: homeDocument.links, homeDocument, docs: [] } }))
    .toMatchObject({ status: "fail", data: { packageLinksComplete: false } });
  const docs = { requestedUrl: url + "docs", response: { ...homepage, url: url + "docs", body: "<h1>API documentation</h1><p>Install the SDK.</p>" + body } };
  expect(checkSdkReferences([], { homepage: { ...homepage, body: "" }, docs: { homeLinks: [], docs: [docs] } }).data)
    .toMatchObject({ packageLinkPages: [url, url + "docs"], packageLinksComplete: false });
});

it.each(["Go get started", "https://other.test/npmjs.com/package/test", '<script src="https://unpkg.com/ui"></script>'])(
  "does not infer a published SDK from %s", content => expect(checkSdkReferences(sources(content)).status).toBe("fail"),
);
