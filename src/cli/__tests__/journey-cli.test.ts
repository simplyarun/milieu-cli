import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fork, spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const cli = resolve(process.env.MILIEU_TEST_INSTALLED_CLI ?? "dist/cli/index.js");
const preload = resolve("scripts/test-fixtures/journey-io.ts");
const canary = "synthetic-journey-credential-only";
const environment = { ...process.env };
delete environment.OPENAI_API_KEY;
let dir: string;
const call = (args: string[], env = environment, mockIO = false) => spawnSync(process.execPath,
  [...(mockIO ? ["--import", preload] : []), cli, "journey", ...args], { encoding: "utf8", env, cwd: dir });

describe.skipIf(!existsSync(cli))("Journey built CLI", () => {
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
  it.skipIf(process.platform === "win32")("relays real SIGINT to pending I/O and emits exactly one partial report", async () => {
    expect(call(["init", "cancel.json", "--kind", "api_read"]).status).toBe(0);
    const child = fork(cli, ["journey", "run", "cancel.json", "--target", "baseline", "--provider", "openai",
      "--model", "fixture", "--repeat", "3", "--json"], { cwd: dir, silent: true, execArgv: ["--import", preload],
      env: { ...environment, OPENAI_API_KEY: canary, JOURNEY_TEST_MODE: "interrupt" } });
    let stdout = "", stderr = "";
    const notices: unknown[] = [];
    child.stdout!.on("data", part => { stdout += part; });
    child.stderr!.on("data", part => { stderr += part; });
    child.on("message", message => {
      notices.push(message);
      if (message === "pending") child.kill("SIGINT");
    });
    const timeout = setTimeout(() => child.kill("SIGKILL"), 6000);
    try {
      const exit = await new Promise(resolve => child.once("close", resolve));
      expect(exit).toBe(130);
      expect(notices).toEqual(["pending", "aborted"]);
      expect(stdout + stderr).not.toContain(canary);
      const report = JSON.parse(stdout);
      expect(report).toMatchObject({ kind: "journey_run", status: "cancelled", control: null,
        counts: { planned: 3, pass: 1, fail: 0, inconclusive: 1, notStarted: 1 } });
      expect(report.attempts[1].events.at(-1).kind).toBe("interruption");
    } finally { clearTimeout(timeout); }
  }, 8000);
});
