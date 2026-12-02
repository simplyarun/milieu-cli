import { workerData, MessageChannel } from "node:worker_threads";
import { serialize, deserialize } from "node:v8";
import {
  runReachabilityBridge, runStandardsBridge, runSeparationBridge, runSchemaBridge, runContextBridge,
} from "../bridges/index.js";
import { runWithBridgeTransport, type HttpGetOptions } from "../utils/http-client.js";
import { analysisLimit, finishAnalysis } from "../utils/analysis-worker-entry.js";
import { fitsBridgeOutput } from "./bridge-output.js";
import type { BridgeJob, BridgeProbe } from "./bridge-session.js";
import type { ScanContext } from "./types.js";

const job: BridgeJob = workerData;
const runners = { 1: runReachabilityBridge, 2: runStandardsBridge, 3: runSeparationBridge, 4: runSchemaBridge, 5: runContextBridge };

class ProbeLimit extends Error {}

function probe<T>(url: string, options: HttpGetOptions | undefined, binary: boolean): Promise<T> {
  if (!fitsBridgeOutput({ url, options }, 64 * 1024, false)) throw new ProbeLimit();
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel();
    port1.once("message", (value: T) => { port1.close(); resolve(value); });
    const request: BridgeProbe = { url, options, binary, reply: port2 };
    job.transport.postMessage(request, [port2]);
  });
}

async function analyzeBridge(): Promise<void> {
  const context: ScanContext = { ...job.context, shared: job.snapshot ? deserialize(job.snapshot) : {} };
  const result = await runWithBridgeTransport({
    get: (url, options) => probe(url, options, false),
    bytes: (url, options) => probe(url, options, true),
  }, () => runners[job.id](context));

  // Bound both structured data crossing to the caller and evidence retained for the next bridge.
  const reportLimit = 2 * 1024 * 1024;
  const snapshotLimit = 48 * 1024 * 1024;
  if (!fitsBridgeOutput(result, reportLimit, false)) {
    analysisLimit("Bridge report exceeds the analysis output limit");
  } else if (job.id <= 2 && !result.abort) {
    if (!fitsBridgeOutput(context.shared, snapshotLimit, true)) {
      analysisLimit("Shared evidence exceeds the analysis output limit");
    } else {
      const snapshot = serialize(context.shared);
      if (snapshot.byteLength > snapshotLimit) analysisLimit("Shared evidence exceeds the analysis output limit");
      else finishAnalysis({ result, snapshot }, [snapshot.buffer]);
    }
  } else {
    finishAnalysis({ result });
  }
}

try {
  await analyzeBridge();
} catch (error) {
  if (error instanceof ProbeLimit) analysisLimit("Probe exceeds the analysis output limit");
  else if (error instanceof RangeError) analysisLimit("Bridge exceeds analysis capacity");
  else throw new Error("Bridge analysis failed");
} finally {
  job.transport.close();
}
