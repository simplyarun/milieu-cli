// Run with an installed candidate. Inputs come from a reviewed fixture directory.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const [cliFile, fixtureDir, outputDir, provider, model] = process.argv.slice(2);
if (!outputDir || !model || !["ollama", "openai"].includes(provider)) {
  throw new Error("Expected installed CLI JS path, fixture directory, new results directory, provider, and model");
}
const cli = resolve(cliFile);
await mkdir(outputDir);
const cliVersion = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8" }).trim();
const runtime = provider === "ollama"
  ? (await (await fetch("http://127.0.0.1:11434/api/version", { redirect: "error", signal: AbortSignal.timeout(10_000) })).json()).version
  : "OpenAI Chat Completions";
const rows = [];
for (const kind of ["grounded_answer", "api_read"]) {
  const casePath = join(fixtureDir, kind + ".json");
  const c = JSON.parse(await readFile(casePath, "utf8"));
  for (const target of ["working", "broken"]) {
    const result = spawnSync(process.execPath, [cli, "journey", "run", casePath, "--target", target,
      "--provider", provider, "--model", model, "--repeat", "5", "--json"], { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 });
    if (result.error) throw result.error;
    const report = JSON.parse(result.stdout);
    const file = kind + "-" + target + ".json";
    await writeFile(join(outputDir, file), JSON.stringify(report) + "\n");
    const expectedPath = c.expect.sourcePath ?? c.expect.apiPath;
    const demonstratesFault = (a: any) => a.verdict === "fail" && a.assertions.some((check: any) =>
      check.verdict === "fail" && (kind === "api_read"
        ? check.id === "items-array" && check.code === "POINTER_MISMATCH" && check.observed?.missing === true
        : check.code === "PASSAGE_MISMATCH") &&
      check.evidenceIds.some((id: string) => a.events.some((e: any) => e.id === id && e.path === expectedPath && e.status === 200)));
    const demonstrated = report.attempts?.filter(demonstratesFault).length ?? 0;
    const desired = target === "working" ? "pass" : "fail";
    const controlOK = kind === "grounded_answer" ? report.control === null :
      report.control?.verdict === desired && (desired === "pass" || demonstratesFault(report.control));
    const ok = result.status === 0 && report.kind === "journey_run" && report.mode === "live" &&
      report.status === "completed" && report.model.provider === provider && report.model.requested === model &&
      report.model.resolved.length === 1 && (provider !== "ollama" || !!report.model.digest) &&
      report.counts.planned === 5 && report.counts.notStarted === 0 && controlOK &&
      (target === "working" ? report.counts.pass >= 4 : report.counts.pass === 0 && demonstrated >= 4);
    rows.push({ file, ok, exit: result.status, model: report.model, durationMs: report.durationMs,
      counts: report.counts, demonstrated, control: report.control?.verdict, code: report.code,
      inconclusive: report.attempts?.filter((a: any) => a.verdict === "inconclusive").map((a: any) => a.code) });
  }
}
const identities = new Set(rows.map(row => JSON.stringify(row.model)));
const ok = rows.every(row => row.ok) && identities.size === 1;
const summary = { ok, cliVersion, node: process.version, os: process.platform, arch: process.arch, provider, runtime, rows };
await writeFile(join(outputDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(ok ? "Live qualification passed." : "Live qualification failed. See summary.json.");
if (!ok) process.exitCode = 1;
