import { Worker, type Transferable } from "node:worker_threads";

export class AnalysisLimitError extends Error {}

export const ANALYSIS_TIME_LIMIT_MS = 60_000;

interface AnalysisOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  transferList?: Transferable[];
}

/** Run one analysis in its own V8 heap. The parent owns its clock and cancellation. */
export async function runAnalysisWorker<Output>(entry: URL, input: unknown, options: AnalysisOptions = {}): Promise<Output> {
  const { signal, timeoutMs = ANALYSIS_TIME_LIMIT_MS } = options;
  signal?.throwIfAborted();

  // Installed packages contain JS. Source commands (tsx and Vitest) resolve .js imports to .ts.
  let executable = entry;
  if (import.meta.url.endsWith(".ts") && entry.pathname.endsWith(".js")) {
    const source = new URL(entry);
    source.pathname = source.pathname.slice(0, -3) + ".ts";
    const loader = import.meta.resolve("tsx/esm/api");
    executable = new URL("data:text/javascript," + encodeURIComponent(
      `import { register } from ${JSON.stringify(loader)}; register(); await import(${JSON.stringify(source.href)});`
    ));
  }
  const worker = new Worker(executable, {
    workerData: input,
    transferList: options.transferList,
    // Do not re-run the caller's CLI preload scripts for each page or bridge.
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16 },
  });
  let timer: NodeJS.Timeout | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<Output>((resolve, reject) => {
      abort = () => reject(signal?.reason);
      signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new AnalysisLimitError("Analysis time limit exceeded")), timeoutMs);
      worker.once("message", (message: { kind: "result"; value: Output } | { kind: "limit"; message: string }) => {
        if (message.kind === "result") resolve(message.value);
        else reject(new AnalysisLimitError(message.message));
      });
      worker.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ERR_WORKER_OUT_OF_MEMORY") reject(new AnalysisLimitError("Analysis heap limit exceeded"));
        else if (error.code === "ERR_ANALYSIS_HEAP_OVERRIDE") reject(new AnalysisLimitError(error.message));
        else reject(error);
      });
      worker.once("exit", code => reject(new Error(`Analysis worker exited before returning a result (code ${code})`)));
    });
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
    await worker.terminate();
  }
}
