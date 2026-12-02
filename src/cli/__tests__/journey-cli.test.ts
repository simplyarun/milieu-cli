import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { fork, spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = resolve(process.env.MILIEU_TEST_INSTALLED_CLI ?? "dist/cli/index.js");
const archived = resolve("src/journey/__tests__/fixtures/catalog-rc4-v1.json");
const preload = pathToFileURL(resolve("scripts/test-fixtures/journey-io.ts")).href;
const canary = "synthetic-journey-credential-only";
const environment = { ...process.env };
delete environment.OPENAI_API_KEY;
let dir: string;
const call = (args: string[], env = environment, mockIO = false) => spawnSync(process.execPath,
  [...(mockIO ? ["--import", preload] : []), cli, "journey", ...args], { encoding: "utf8", env, cwd: dir, timeout: 15_000 });

describe("Journey built CLI", () => {
  beforeAll(async () => { dir = await mkdtemp(join(tmpdir(), "journey-cli-")); });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });
  it.each([["run", "--unknown"], ["validate"], ["init", "new"], ["misspelled"], ["demo", "extra"], ["compare", "one"]])(
    "emits one versioned document for rejected arguments %s", (...args) => {
      const result = call([...args, "--json"]);
      expect(result.status).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({ schemaVersion: 1, kind: "journey_error", code: "INVALID_ARGUMENT" });
      expect(result.stderr).toContain("INVALID_ARGUMENT");
    });
  it("runs demo, exclusive init, validation and direct-control comparison through Commander", async () => {
    const result = call(["demo", "--json"]);
    expect(result.status).toBe(0);
    const demo = JSON.parse(result.stdout);
    expect(demo).toMatchObject({ kind: "journey_demo", ok: true });
    const [working, broken] = demo.runs.filter((r: { caseKind: string }) => r.caseKind === "api_read");
    for (const r of [working, broken]) await writeFile(join(dir, r.target.name + ".json"), JSON.stringify(r));
    const gate = call(["compare", "working.json", "broken.json", "--gate", "--json"]);
    expect(gate.status).toBe(1);
    expect(JSON.parse(gate.stdout).controlChange).toBe("regression");
    const init = ["init", "case.json", "--kind", "api_read"];
    expect(call(init).status).toBe(0);
    const original = await readFile(join(dir, "case.json"), "utf8");
    expect(call([...init, "--json"]).status).toBe(2);
    expect(await readFile(join(dir, "case.json"), "utf8")).toBe(original);
    expect(JSON.parse(call(["validate", "case.json", "--json"]).stdout).kind).toBe("journey_validation");
    expect(JSON.parse(call(["doctor", "--json"]).stdout).kind).toBe("journey_doctor");
    const doctor = call(["doctor", "--provider", "openai", "--model", "fixture", "--json"]);
    expect(doctor.status).toBe(2);
    expect(doctor.stderr).toContain("OPENAI_API_KEY");
  });
  it("inspects v1 and v2 evidence, the three API controls and a demo envelope", async () => {
    const demo = JSON.parse(call(["demo", "--json"]).stdout);
    const path = async (name: string, value: unknown) => {
      await writeFile(join(dir, name), JSON.stringify(value));
      return name;
    };
    const envelope = call(["inspect", await path("envelope.json", demo), "--json"]);
    expect(envelope.status).toBe(2);
    expect(JSON.parse(envelope.stdout)).toMatchObject({ code: "INVALID_REPORT", message: expect.stringMatching(/one journey_run/i) });
    const historical = call(["inspect", archived, "--json"]);
    expect(historical.status).toBe(0);
    expect(JSON.parse(historical.stdout).schemaVersion).toBe(1);
    const [working, broken, missing] = demo.runs.filter((r: {caseKind: string}) => r.caseKind === "api_read");
    await path("payload.json", broken);
    await path("work.json", working);
    await path("missing.json", missing);
    const inspect = call(["inspect", "missing.json", "--verbose"]);
    expect(inspect.status).toBe(0);
    expect(inspect.stdout).toMatch(/api\.docs_excerpt fail/);
    expect(inspect.stdout).toMatch(/items-array pass/);
    expect(inspect.stdout).toMatch(/Direct API control: pass/);
    expect(inspect.stdout).toMatch(/Event trace/);
    expect(JSON.parse(call(["inspect", "payload.json", "--json"]).stdout)).toEqual(broken);
    const unchanged = call(["compare", "payload.json", "payload.json", "--gate"]);
    expect(unchanged.status).toBe(0);
    expect(unchanged.stdout).toMatch(/0\/1 passed.*0 inconclusive/);
    expect(unchanged.stdout).toMatch(/fail -> fail.*no new regression/);
    const advisory = call(["compare", "work.json", "missing.json"]);
    expect(advisory.stdout).not.toContain("Gate:");
    expect(advisory.stdout).toContain("-100 percentage points");
    const ground = await path("ground.json", demo.runs[0]);
    expect(call(["compare", ground, ground, "--gate"]).status).toBe(2);
    expect(call(["compare", archived, "work.json", "--gate"]).status).toBe(2);
  }, 20_000);
  it.each(["recover", "invalid"])("keeps %s decision diagnostics and guidance free of rejected model text", async mode => {
    const name = mode + ".case.json";
    expect(call(["init", name, "--kind", "api_read"]).status).toBe(0);
    const result = call(["run", name, "--target", "baseline", "--provider", "openai", "--model", "fixture", "--json"],
      { ...environment, OPENAI_API_KEY: canary, JOURNEY_TEST_MODE: mode }, true);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.attempts[0].verdict).toBe(mode === "recover" ? "pass" : "inconclusive");
    const errors = report.attempts[0].events.filter((event: {code?: string}) => event.code === "INVALID_DECISION");
    expect(errors).toHaveLength(mode === "recover" ? 1 : 2);
    const file = mode + ".json";
    await writeFile(join(dir, file), result.stdout);
    const inspected = call(["inspect", file, "--verbose"]);
    expect(inspected.stdout).toContain("NAVIGATION_EVIDENCE_IDS");
    expect(inspected.stdout + inspected.stderr + result.stdout + result.stderr).not.toContain(canary);
    if (mode === "invalid") {
      for (const event of errors) delete event.preview;
      await writeFile(join(dir, file), JSON.stringify(report));
      const generic = call(["inspect", file, "--verbose"]);
      expect(generic.stdout).toContain("INVALID_DECISION");
      expect(generic.stdout).not.toContain("NAVIGATION_EVIDENCE_IDS");
    }
  });
  it("redacts configured credentials in outputs, errors, model history and product requests", () => {
    const env = { ...environment, OPENAI_API_KEY: canary };
    expect(call(["init", "key-case.json", "--kind", "api_read"]).status).toBe(0);
    const result = call(["run", "key-case.json", "--target", "baseline", "--provider", "openai", "--model", "fixture", "--json"], env, true);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.counts.pass).toBe(1);
    expect(report.control.verdict).toBe("pass");
    expect(result.stdout + result.stderr).not.toContain(canary);
    expect(report.attempts[0].answer).toContain("[REDACTED]");
    const error = call(["demo", "--" + canary, "--json"], env);
    expect(error.status).toBe(2);
    expect(error.stdout + error.stderr).not.toContain(canary);
  });
  it.skipIf(process.platform === "win32").each([
    ["SIGINT", "interrupt", 130], ["SIGTERM", "interrupt", 143], ["SIGINT", "second-signal", 143],
  ] as const)("handles %s during %s with exit %d", async (signal, mode, exitCode) => {
    expect(call(["init", signal + mode + ".json", "--kind", "api_read"]).status).toBe(0);
    const child = fork(cli, ["journey", "run", signal + mode + ".json", "--target", "baseline", "--provider", "openai",
      "--model", "fixture", "--repeat", "3", "--json"], { cwd: dir, silent: true, execArgv: ["--import", preload],
      env: { ...environment, OPENAI_API_KEY: canary, JOURNEY_TEST_MODE: mode } });
    let stdout = "", stderr = "";
    const notices: unknown[] = [];
    child.stdout!.on("data", part => { stdout += part; });
    child.stderr!.on("data", part => { stderr += part; });
    child.on("message", message => {
      notices.push(message);
      if (message === "pending") child.kill(signal);
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    try {
      const exit = await new Promise(resolve => child.once("close", resolve));
      expect(exit).toBe(exitCode);
      if (mode === "second-signal") {
        expect(notices).toEqual(["pending"]);
        expect(stdout).toBe("");
        return;
      }
      expect(notices).toEqual(["pending", "aborted"]);
      expect(stdout + stderr).not.toContain(canary);
      const report = JSON.parse(stdout);
      expect(report).toMatchObject({ kind: "journey_run", status: "cancelled", control: null,
        counts: { planned: 3, pass: 1, fail: 0, inconclusive: 1, notStarted: 1 } });
      expect(report.attempts[1].events.at(-1).kind).toBe("interruption");
      await writeFile(join(dir, "partial.json"), stdout);
      const inspect = call(["inspect", "partial.json"]);
      expect(inspect.status).toBe(0);
      expect(inspect.stdout).toMatch(/1 not started/);
      expect(inspect.stdout).toMatch(/inconclusive \(interrupted\)/);
    } finally { clearTimeout(timeout); }
  }, 20_000);
});
