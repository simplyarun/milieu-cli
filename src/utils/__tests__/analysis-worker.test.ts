import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { AnalysisLimitError, runAnalysisWorker } from "../analysis-worker.js";

function fixture(source: string): URL {
  return new URL("data:text/javascript," + encodeURIComponent(
    'import { parentPort, workerData, resourceLimits } from "node:worker_threads";' + source
  ));
}

describe("analysis worker lifecycle", () => {
  it("returns results from a separately limited heap", async () => {
    const entry = fixture('parentPort.postMessage({ kind: "result", value: resourceLimits });');
    await expect(runAnalysisWorker(entry, null)).resolves.toMatchObject({ maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 });
  });

  it("enforces its own timer and releases a worker blocked in a synchronous wait", async () => {
    const entry = fixture("Atomics.wait(new Int32Array(workerData), 0, 0, 5000);");
    await expect(runAnalysisWorker(entry, new SharedArrayBuffer(4), { timeoutMs: 100 })).rejects.toThrow(AnalysisLimitError);
  });

  it("honors caller cancellation while synchronous work is in progress", async () => {
    const flag = new Int32Array(new SharedArrayBuffer(4));
    const controller = new AbortController();
    const entry = fixture('const flag = new Int32Array(workerData); Atomics.store(flag, 0, 1); Atomics.notify(flag, 0); Atomics.wait(flag, 0, 1, 5000);');
    const started = Atomics.waitAsync(flag, 0, 0, 2500);
    const result = runAnalysisWorker(entry, flag.buffer, { signal: controller.signal });
    const rejected = expect(result).rejects.toThrow("caller cancelled");
    await started.value;
    controller.abort(new Error("caller cancelled"));
    await rejected;
    expect(Atomics.load(flag, 0)).toBe(1);
  });

  it("survives an actual worker heap limit and can start the next analysis", () => {
    // A small heap in a separate Node process keeps this check independent of Vitest's own heap and CLI flags.
    const moduleUrl = new URL("../../../dist/utils/analysis-worker.js", import.meta.url);
    const done = 'parentPort.postMessage({ kind: "result", value: 42 });';
    const sample = fixture("const rows = []; for (let i = 0; i < 640; i++) rows.push(new Array(8192).fill(i));" + done);
    const script = `
      import assert from "node:assert/strict";
      import { runAnalysisWorker, AnalysisLimitError } from ${JSON.stringify(moduleUrl.href)};
      await assert.rejects(runAnalysisWorker(new URL(${JSON.stringify(sample.href)}), null),
        e => e instanceof AnalysisLimitError && e.message === "Analysis heap limit exceeded");
      assert.equal(await runAnalysisWorker(new URL(${JSON.stringify(fixture(done).href)}), null), 42);
    `;
    execFileSync(process.execPath, ["--max-old-space-size=16", "--input-type=module", "-e", script], { timeout: 8_000 });
  });

  it("rejects a worker that exits without a result", async () => {
    await expect(runAnalysisWorker(fixture(""), null)).rejects.toThrow("exited before returning a result");
  });
});
