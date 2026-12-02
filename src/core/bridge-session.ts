import { MessageChannel, type MessagePort } from "node:worker_threads";
import { runAnalysisWorker } from "../utils/analysis-worker.js";
import { httpGet, httpGetBytes, type HttpGetOptions } from "../utils/http-client.js";
import type { BridgeId, BridgeResult, ScanContext } from "./types.js";

export interface BridgeJob {
  id: BridgeId;
  context: Omit<ScanContext, "shared">;
  snapshot?: Uint8Array;
  transport: MessagePort;
}

export interface BridgeProbe {
  url: string;
  options?: HttpGetOptions;
  binary: boolean;
  reply: MessagePort;
}

export interface BridgeReply<Id extends BridgeId> {
  result: BridgeResult<Id>;
  snapshot?: Uint8Array;
}

/** Keep the shared evidence opaque in the parent. Only bridge workers reconstruct and inspect it. */
export function createBridgeRunner(ctx: ScanContext) {
  let snapshot: Uint8Array | undefined;
  const { signal, timeout, registryLookup } = ctx.options;
  const context = { url: ctx.url, domain: ctx.domain, baseUrl: ctx.baseUrl, options: { timeout, registryLookup } };
  return async <Id extends BridgeId>(id: Id): Promise<BridgeResult<Id>> => {
    const { port1, port2 } = new MessageChannel();
    const lifetime = new AbortController();
    port1.on("message", async ({ url, options: probe, binary, reply }: BridgeProbe) => {
      try {
        if (lifetime.signal.aborted) return;
        const request = { ...probe, signal: lifetime.signal };
        const response = await (binary ? httpGetBytes(url, request) : httpGet(url, request));
        if (!lifetime.signal.aborted) reply.postMessage(response);
      } catch {
        if (!lifetime.signal.aborted) reply.postMessage({ ok: false, error: { kind: "unknown", url, message: "Probe failed" } });
      } finally {
        reply.close();
      }
    });
    try {
      const job: BridgeJob = { id, context, snapshot, transport: port2 };
      const output = await runAnalysisWorker<BridgeReply<Id>>(new URL("./bridge-worker.js", import.meta.url), job,
        { signal, transferList: [port2] });
      if (output.snapshot) snapshot = output.snapshot;
      return output.result;
    } finally {
      lifetime.abort();
      port1.close();
      port2.close();
    }
  };
}
