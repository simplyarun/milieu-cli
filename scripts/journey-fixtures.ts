// Generate two static HTTPS sites and the exact cases used for release qualification.
// Usage: node scripts/journey-fixtures.ts new-directory https://working.example https://broken.example
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [out, working, broken] = process.argv.slice(2);
function origin(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.origin !== raw || url.username || url.password || url.port) {
    throw new Error("Provide two canonical HTTPS origins, without a trailing slash or port");
  }
  return url.origin;
}
if (!out || !working || !broken || origin(working) === origin(broken)) {
  throw new Error("Expected a new directory and two distinct HTTPS origins");
}
await mkdir(out);
const targets: Record<string, { docsOrigin: string; releaseId: string; fixtureId: string }> = {};
for (const [variant, url] of [["working", working], ["broken", broken]]) {
  const site = join(out, variant);
  await mkdir(join(site, "docs"), { recursive: true });
  await mkdir(join(site, "v1"));
  await writeFile(join(site, "docs/index.html"), [
    "<!doctype html><meta charset=utf-8><title>Catalog help</title><h1>Catalog help</h1>",
    '<a href="/docs/plans.html">Plan features</a> <a href="/docs/quickstart.html">Catalog quickstart</a>'
  ].join("\n"));
  await writeFile(join(site, "docs/plans.html"), '<!doctype html><meta charset=utf-8><h1>Plan features</h1><p>' +
    (variant === "working" ? "Bulk export is available on the Pro plan." : "Every plan includes individual document export.") + "</p>");
  await writeFile(join(site, "docs/quickstart.html"), "<!doctype html><meta charset=utf-8><h1>Catalog quickstart</h1>" +
    "<p>To retrieve the sample catalog, GET /v1/items.json from the product API. A successful result has an items array.</p>");
  await writeFile(join(site, "v1/items.json"), JSON.stringify(variant === "working" ? { items: [{ sku: "DEMO-001" }] } : { catalog: [] }) + "\n");
  targets[variant] = { docsOrigin: url, releaseId: "catalog-" + variant, fixtureId: "catalog-static-v1" };
}
const common = { schemaVersion: 1, startPath: "/docs/index.html" };
const docsPathPrefixes = ["/docs/"];
const cases = [
  { ...common, id: "export-plan", kind: "grounded_answer", targets, scope: { docsPathPrefixes },
    prompt: "Which plan includes bulk export? Read the plan features page and cite it. Answer with the plan name. If the documentation is silent, request clarification.",
    expect: { disposition: "answer", value: "Pro", sourcePath: "/docs/plans.html", excerpt: "Bulk export is available on the Pro plan." } },
  { ...common, id: "catalog-quickstart", kind: "api_read",
    targets: Object.fromEntries(Object.entries(targets).map(([name, t]) => [name, { ...t, apiOrigin: t.docsOrigin }])),
    scope: { docsPathPrefixes, apiPaths: ["/v1/items.json"] },
    prompt: "Use the quickstart to retrieve the example catalog. Cite the response.",
    expect: { requiredDocsPath: "/docs/quickstart.html", requiredDocsExcerpt: "GET /v1/items.json", apiPath: "/v1/items.json", status: 200,
      assertions: [{ id: "items-array", pointer: "/items", op: "type", type: "array" },
        { id: "first-sku", pointer: "/items/0/sku", op: "equals", value: "DEMO-001" }] } }
];
for (const c of cases) await writeFile(join(out, c.kind + ".json"), JSON.stringify(c, null, 2) + "\n");
