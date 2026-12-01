import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));
type Measurement = {
  id: string; capability: string; expected: string; observed: string;
  score: number; bridgeScore: number | null; metadataRequests?: string[];
};

// Like the packaging tests, this exercises the compiled public entry point after the CI build.
describe.skipIf(!existsSync(new URL("../../../dist/index.js", import.meta.url)))("labeled scanner replay", () => {
  let rows: Measurement[];
  beforeAll(() => {
    const output = execFileSync(process.execPath,
      ["--permission", "--allow-fs-read=*", "scripts/calibration/run.ts", "."], { cwd: root, encoding: "utf8" });
    rows = JSON.parse(output).results;
  }, 45_000);

  it.each(["mcp-declaration", "developer-docs", "oauth-registration"])("matches the labeled %s observations", capability => {
    const cases = rows.filter(row => row.capability === capability);
    expect(new Set(cases.map(row => row.expected))).toEqual(new Set(["positive", "negative", "unknown"]));
    for (const row of cases) expect(row.observed, row.id).toBe(row.expected);
  });

  it("preserves unscored OAuth evidence while the MCP declaration affects the Standards score", () => {
    const sample = (id: string) => rows.find(row => row.id === id)!;
    expect(sample("mcp-tools").bridgeScore).toBeGreaterThan(sample("mcp-tools-string").bridgeScore!);
    expect(sample("docs-quickstart").bridgeScore).toBeNull();
    const bound = sample("oauth-bound");
    expect(bound.bridgeScore).toBe(sample("oauth-wrong-issuer").bridgeScore);
    expect(bound.metadataRequests).toEqual([
      "GET https://catalog.example/.well-known/oauth-protected-resource/v1/catalog",
      "GET https://catalog.example/.well-known/oauth-authorization-server",
    ]);
    expect(sample("oauth-external").metadataRequests).toEqual([bound.metadataRequests![0]]);
  });
});
