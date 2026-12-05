// Run with an installed candidate. Inputs come from a reviewed fixture directory.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Assessment, EvidenceEvent, RunReport } from "../src/journey/contracts.js";

const [cliFile, fixtureDir, outputDir, provider, model] = process.argv.slice(2);
if (!outputDir || !model || !["ollama", "openai"].includes(provider) || process.argv.length !== 7) {
  throw new Error("Expected installed CLI JS path, fixture directory, new results directory, provider, and model");
}
const cli = resolve(cliFile);
await mkdir(outputDir);
let cliVersion: string | null = null;
let runtime = "OpenAI Chat Completions";
let ok = false;
let setupError: string | undefined;
const rows: Array<{
  file: string; ok: boolean; code?: string; exit?: number | null; signal?: string | null;
  model?: RunReport["model"]; durationMs?: number; counts?: RunReport["counts"];
  demonstrated?: number; control?: string; inconclusive?: Array<string | undefined>;
}> = [];

try {
  cliVersion = execFileSync(process.execPath, [cli, "--version"], { encoding: "utf8", timeout: 10_000 }).trim();
  if (provider === "ollama") {
    try {
      const response = await fetch("http://127.0.0.1:11434/api/version", { redirect: "error", signal: AbortSignal.timeout(10_000) });
      const data = await response.json();
      runtime = response.ok && typeof data.version === "string" && data.version ? data.version : "unreachable";
    } catch {
      runtime = "unreachable";
    }
  }
  for (const kind of ["grounded_answer", "api_read"] as const) {
    const casePath = join(fixtureDir, kind + ".json");
    for (const target of ["working", "broken"]) {
      const file = kind + "-" + target + ".json";
      if (runtime === "unreachable") {
        rows.push({ file, ok: false, code: "RUNTIME_UNAVAILABLE" });
        continue;
      }
      let exit: number | null = null;
      let signal: NodeJS.Signals | null = null;
      let code = "INVALID_FIXTURE";
      try {
        const c = JSON.parse(await readFile(casePath, "utf8"));
        const expectedPath = kind === "grounded_answer" ? c.expect.sourcePath : c.expect.apiPath;
        const result = spawnSync(process.execPath, [cli, "journey", "run", casePath, "--target", target,
          "--provider", provider, "--model", model, "--repeat", "5", "--json"], {
          encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 12 * 60_000,
        });
        exit = result.status;
        signal = result.signal;
        if (result.error || signal) {
          rows.push({ file, exit, signal, ok: false, code: (result.error as NodeJS.ErrnoException | undefined)?.code ?? "PROCESS_INTERRUPTED" });
          continue;
        }
        code = "INVALID_CLI_OUTPUT";
        const output = JSON.parse(result.stdout);
        if (output?.kind !== "journey_run") {
          const diagnostic = output?.kind === "journey_error" && typeof output.code === "string" &&
            /^[A-Z_]{1,64}$/.test(output.code) ? output.code : code;
          rows.push({ file, exit, signal, ok: false, code: diagnostic });
          continue;
        }
        const report: RunReport = output;
        const demonstratesFault = (assessment: Assessment & { events: EvidenceEvent[] }) =>
          assessment.verdict === "fail" && assessment.assertions.some(check => {
            if (check.verdict !== "fail") return false;
            const expectedFault = kind === "grounded_answer" ? check.code === "PASSAGE_MISMATCH" :
              check.id === "items-array" && check.code === "POINTER_MISMATCH" &&
              typeof check.observed === "object" && check.observed !== null && "missing" in check.observed;
            return expectedFault && check.evidenceIds.some(id => assessment.events.some(event =>
              event.id === id && event.path === expectedPath && event.status === 200));
          });
        const demonstrated = report.attempts.filter(demonstratesFault).length;
        const desired = target === "working" ? "pass" : "fail";
        const controlOK = kind === "grounded_answer" ? report.control === null :
          report.control?.verdict === desired && (desired === "pass" || demonstratesFault(report.control));
        const qualified = exit === 0 && report.caseKind === kind && report.mode === "live" &&
          report.status === "completed" && report.model.provider === provider && report.model.requested === model &&
          report.model.resolved.length === 1 && (provider !== "ollama" || !!report.model.digest) &&
          report.counts.planned === 5 && report.counts.notStarted === 0 && controlOK &&
          (target === "working" ? report.counts.pass >= 4 : report.counts.pass === 0 && demonstrated >= 4);
        code = "ARTIFACT_WRITE_FAILED";
        await writeFile(join(outputDir, file), JSON.stringify(report) + "\n");
        rows.push({ file, ok: qualified, exit, model: report.model, durationMs: report.durationMs,
          counts: report.counts, demonstrated, control: report.control?.verdict,
          inconclusive: report.attempts.filter(a => a.verdict === "inconclusive").map(a => a.code) });
      } catch {
        rows.push({ file, exit, signal, ok: false, code });
      }
    }
  }
  const identities = new Set(rows.map(row => JSON.stringify(row.model)));
  ok = rows.length === 4 && rows.every(row => row.ok) && identities.size === 1;
} catch {
  setupError = "CLI_VERSION_UNAVAILABLE";
} finally {
  const summary = { ok, cliVersion, ...(setupError && { setupError }), node: process.version, os: process.platform, arch: process.arch, provider, runtime, rows };
  await writeFile(join(outputDir, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(ok ? "Live qualification passed." : "Live qualification failed. See summary.json.");
  if (!ok) process.exitCode = 1;
}
