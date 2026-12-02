import { getHeapStatistics } from "node:v8";
import { parentPort, type Transferable } from "node:worker_threads";

// V8 flags supplied to the host process can override a Worker's requested heap sizes.
if (getHeapStatistics().heap_size_limit > 160 * 1024 * 1024) {
  throw Object.assign(new Error("Host V8 settings exceed the analysis heap limit"), { code: "ERR_ANALYSIS_HEAP_OVERRIDE" });
}

export function finishAnalysis(value: unknown, transferList: readonly Transferable[] = []): void {
  parentPort!.postMessage({ kind: "result", value }, transferList);
}

export function analysisLimit(message: string): void {
  parentPort!.postMessage({ kind: "limit", message });
}
