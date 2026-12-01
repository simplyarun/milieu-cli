import { writeFile } from "node:fs/promises";
import { terminalText } from "../render/terminal-text.js";
import { caseFingerprint, readCase, selectTarget } from "./case.js";
import { compareRuns } from "./compare.js";
import { type Assessment, type EvidenceEvent, JourneyFault, type RunReport } from "./contracts.js";
import { caseTemplate, runDemo } from "./demo.js";
import { createProvider, doctor, redactCredential } from "./providers.js";
import { readRunReport } from "./report-validation.js";
import { runJourney } from "./runner.js";
import { createProductTransport } from "./transport.js";

interface Options {
  json?: boolean; kind?: string; provider?: string; model?: string; probe?: boolean;
  repeat?: string; target?: string; gate?: boolean;
}

function safe(text: string): string {
  return terminalText(redactCredential(text));
}
function json(value: unknown): string {
  // Preserve opaque report identities. Escaping the remaining terminal-control
  // code points keeps the JSON transport safe without changing decoded values.
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "string" ? redactCredential(item) : item)
    .replace(/[\u007f-\u009f\p{Bidi_Control}\u2028\u2029]/gu, char =>
      "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}
function emit(report: unknown, human: string, jsonMode?: boolean): void {
  process.stdout.write((jsonMode ? json(report) : human) + "\n");
}
export function writeJourneyError(code: string, message: string, jsonMode: boolean, exit = 2): void {
  const diagnostic = safe(message);
  if (jsonMode) emit({ schemaVersion: 1, kind: "journey_error", code, message: diagnostic }, "", true);
  process.stderr.write(safe(code) + ": " + diagnostic + "\n");
  process.exitCode = exit;
}
function assessmentLines(result: Assessment, events: EvidenceEvent[]): string[] {
  const first = result.assertions.find(check => result.verdict !== "pass" && check.verdict === result.verdict);
  if (!first) return result.code ? ["    " + safe(result.code)] : [];
  const lines = [`    ${safe(first.id)} ${first.verdict} (${safe(first.code ?? "UNKNOWN")}): expected ${json(first.expected)}, observed ${json(first.observed)}`];
  for (const id of first.evidenceIds) {
    const event = events.find(e => e.id === id);
    if (event) lines.push(`    ${safe(id)}  ${event.kind} ${safe(event.path ?? "")} ${event.status ?? ""} ${safe(event.preview ?? "")}`.trimEnd());
  }
  return lines;
}
function renderRun(run: RunReport): string {
  const { pass, fail, inconclusive, notStarted } = run.counts;
  const counts = `${pass} pass, ${fail} fail, ${inconclusive} inconclusive, ${notStarted} not started`;
  const title = `${safe(run.caseId)} / ${safe(run.target.name)}: ${counts} (${run.status})`;
  const lines = [run.mode === "scripted" ? "Scripted fixture | " + title : title];
  for (const attempt of run.attempts) {
    lines.push(`  Attempt ${attempt.ordinal}: ${attempt.verdict}`, ...assessmentLines(attempt, attempt.events));
    if (attempt.verdict !== "pass" && run.control?.verdict === "pass") {
      const last = attempt.events.filter(e => e.kind !== "finish").at(-1);
      if (last) lines.push(`    Last observed step: ${safe(last.id)} ${last.kind} ${safe(last.path ?? "")}`.trimEnd());
    }
  }
  if (run.control) lines.push(`  Direct API control: ${run.control.verdict}`, ...assessmentLines(run.control, run.control.events));
  return lines.join("\n");
}

async function live(path: string, opts: Options): Promise<void> {
  const repeat = opts.repeat ?? "1";
  if (!/^(?:[1-9]|10)$/.test(repeat)) throw new Error("--repeat must be an integer from 1 through 10");
  const c = await readCase(path).catch(error => {
    writeJourneyError("INVALID_CASE", error instanceof Error ? error.message : "Invalid case", !!opts.json);
    return null;
  });
  if (!c) return;
  const target = opts.target!;
  selectTarget(c, target);
  const cancel = new AbortController();
  const interrupt = () => cancel.abort();
  process.on("SIGINT", interrupt);
  try {
    const backend = await createProvider(opts.provider!, opts.model!, cancel.signal);
    const run = await runJourney(c, {
      target, repeat: Number(repeat), mode: "live", backend, transport: createProductTransport, signal: cancel.signal
    });
    emit(run, renderRun(run), opts.json);
    if (run.status === "cancelled") process.exitCode = 130;
    else if (!(run.counts.pass + run.counts.fail) && (!run.control || run.control.verdict === "inconclusive")) process.exitCode = 2;
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
    writeJourneyError("CANCELLED", "Interrupted during setup", !!opts.json, 130);
  } finally {
    process.removeListener("SIGINT", interrupt);
  }
}

export async function executeJourney(name: string, args: string[], opts: Options): Promise<void> {
  let code = "INVALID_ARGUMENT";
  try {
    switch (name) {
      case "demo": {
        const demo = await runDemo();
        emit(demo, demo.runs.map(renderRun).join("\n\n"), opts.json);
        if (!demo.ok) process.exitCode = 2;
        break;
      }
      case "init": {
        if (opts.kind !== "api_read" && opts.kind !== "grounded_answer") throw new Error("--kind must be grounded_answer or api_read");
        const template = caseTemplate(opts.kind);
        code = "CREATE_CASE";
        await writeFile(args[0], JSON.stringify(template, null, 2) + "\n", { flag: "wx" });
        emit({ schemaVersion: 1, kind: "journey_init", path: args[0], caseKind: opts.kind },
          "Created " + safe(args[0]) + ". Edit its targets, then run journey validate.", opts.json);
        break;
      }
      case "validate": {
        code = "INVALID_CASE";
        const c = await readCase(args[0]);
        const targets = Object.keys(c.targets);
        emit({ schemaVersion: 1, kind: "journey_validation", caseId: c.id, caseKind: c.kind, caseFingerprint: caseFingerprint(c), targets },
          `Valid ${safe(c.kind)} case ${safe(c.id)}. Targets: ${targets.map(safe).join(", ")}`, opts.json);
        break;
      }
      case "doctor": {
        code = "PROVIDER_SETUP";
        const result = await doctor(opts);
        emit(result, "Journey provider setup\n" + Object.entries(result).filter(([k]) => !["schemaVersion","kind"].includes(k))
          .map(([k,v]) => "  " + safe(k) + ": " + (typeof v === "string" ? safe(v) : json(v))).join("\n"), opts.json);
        break;
      }
      case "run":
        await live(args[0], opts);
        break;
      case "compare": {
        code = "INVALID_REPORT";
        const [before, after] = await Promise.all(args.map(readRunReport));
        const { report, exitCode } = compareRuns(before, after, opts.gate);
        const summary = report.compatible
          ? `Direct API control: ${report.controlChange}` : "Incompatible: " + report.mismatches.map(safe).join(", ");
        emit(report, [summary, renderRun(before), renderRun(after)].join("\n\n"), opts.json);
        if (exitCode) process.exitCode = exitCode;
        break;
      }
    }
  } catch (error) {
    const hints: Record<string, string> = {
      MODEL_AUTH: "Set OPENAI_API_KEY in the invoking environment and check project access.",
      MODEL_NOT_INSTALLED: "Run ollama list and pass an installed model name to --model.",
      MODEL_UNAVAILABLE: "Check the selected provider is reachable, then run journey doctor with --provider and --model.",
      INVALID_PROVIDER: "Choose ollama or openai for --provider.",
      PROVIDER_REQUIRED: "Supply --provider ollama or --provider openai.",
      MODEL_REQUIRED: "Supply --model with --probe.",
      INVALID_MODEL: "Provide the provider's model identifier.",
      PROBE_FAILED: "The model did not return the requested structured decision."
    };
    const message = error instanceof JourneyFault ? hints[error.code] ?? error.code :
      error instanceof Error ? error.message : "Journey command failed";
    writeJourneyError(error instanceof JourneyFault ? error.code : code, message, !!opts.json);
  }
}
