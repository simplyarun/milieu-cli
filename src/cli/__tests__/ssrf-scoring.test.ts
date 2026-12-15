import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe("built CLI with a restricted DNS answer", () => {
  const cli = resolve(process.env.MILIEU_TEST_INSTALLED_CLI ?? "dist/cli/index.js");
  let directory: string;
  beforeAll(() => {
    directory = mkdtempSync(join(tmpdir(), "milieu-dns-"));
    writeFileSync(join(directory, "offline.cjs"), `
      require("node:dns/promises").lookup = async host => [
        { address: host === "http.example" ? "198.19.7.44" : "198.18.7.44", family: 4 }
      ];
      require("node:net").Socket.prototype.connect = () => { throw new Error("Network disabled"); };
    `);
  });
  afterAll(() => rmSync(directory, { recursive: true, force: true }));

  function scan(url: string, ...flags: string[]) {
    const result = spawnSync(process.execPath,
      ["--require", join(directory, "offline.cjs"), cli, "scan", url, ...flags],
      { encoding: "utf8", timeout: 15_000 });
    expect(result.status).toBe(1);
    return result;
  }

  it.each(["https://https.example", "http://http.example"])("retains an unscored report for %s", url => {
    const { stdout, stderr } = scan(url, "--json");
    expect(stderr).toBe("");
    const report = JSON.parse(stdout);
    expect(report).toMatchObject({
      ok: true, incomplete: true, overallScore: null, overallScoreLabel: null,
      requestContext: { started: 0, denied: 0 },
    });
    expect(report.bridges).toHaveLength(5);
    expect(report.bridges[0]).toMatchObject({
      score: null, scoreLabel: null, abort: true, abortReason: "ssrf_blocked",
      measurement: { measured: 0, eligible: 1 },
      checks: [{ id: "https_available", status: "error" }],
    });
    expect(report.bridges[0].checks[0].why ?? "").not.toMatch(/insecure|HTTPS is required/i);
    for (const bridge of report.bridges.slice(1)) expect(bridge.status).toBe("not_evaluated");
  });

  it("prints the scan origin without the ignored input path, query or fragment", () => {
    const target = "https://https.example/private-path?key=private-value#private-anchor";
    const json = scan(target, "--json", "--pretty");
    expect(JSON.parse(json.stdout).url).toBe("https://https.example");
    const terminal = scan(target, "--verbose", "--no-color");
    expect(terminal.stdout).toContain("Scanned origin: https://https.example");
    const invalid = scan("staging:8443/private-path?key=private-value", "--json");
    expect(JSON.parse(invalid.stdout).error.message).toContain("https://staging:8443");
    for (const { stdout, stderr } of [json, terminal, invalid]) {
      expect(stdout + stderr).not.toContain("private-");
    }
  }, 30_000);

  it("explains the block without a failing score or request budget warning", () => {
    const { stdout, stderr } = scan("https://https.example", "--no-color");
    expect(stdout + stderr).toContain("Scan blocked");
    expect(stdout + stderr).not.toMatch(/overall score: 0|0 \(fail\)|budget exhausted|--max-requests|target unreachable/i);
  });

  it("keeps quiet mode silent", () => {
    const { stdout, stderr } = scan("https://https.example", "--quiet");
    expect(stdout + stderr).toBe("");
  });
});
