import { MessageChannel, type MessagePort } from "node:worker_threads";
import { ANALYSIS_TIME_LIMIT_MS, runAnalysisWorker } from "../utils/analysis-worker.js";
import { httpGet, httpGetBytes, type HttpGetOptions } from "../utils/http-client.js";
import type { BridgeId, BridgeResult, HttpFailure, ScanContext } from "./types.js";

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

/**
 * What a probe answers its bridge. One the probe deadline cut off answers as a timeout: "cancelled" is the caller's
 * own cancellation, which no check has to grade. Any other answer stands, however late it arrived.
 */
export function probeReply<Response extends { ok: true } | HttpFailure>(response: Response, deadlinePassed: boolean): Response | HttpFailure {
  return deadlinePassed && !response.ok && response.error.kind === "cancelled"
    ? { ok: false, error: { kind: "timeout", message: "Bridge time limit reached", url: response.error.url } } : response;
}

/** Keep the shared evidence opaque in the parent. Only bridge workers reconstruct and inspect it. */
export function createBridgeRunner(ctx: ScanContext) {
  let snapshot: Uint8Array | undefined;
  const { signal, timeout, registryLookup } = ctx.options;
  const context = { url: ctx.url, domain: ctx.domain, baseUrl: ctx.baseUrl, options: { timeout, registryLookup } };
  return async <Id extends BridgeId>(id: Id): Promise<BridgeResult<Id>> => {
    const { port1, port2 } = new MessageChannel();
    const lifetime = new AbortController();
    // Probes stop before the bridge time limit, so the bridge can still report what it measured.
    // Reachability keeps the whole limit: it reads a timeout as the site being unreachable, and a probe ended
    // early, or never sent, would say that of a homepage that was not given its time.
    const probes = new AbortController();
    const deadline = id === 1 ? undefined : setTimeout(() => probes.abort(), ANALYSIS_TIME_LIMIT_MS * 5 / 6);
    const probeSignal = AbortSignal.any([lifetime.signal, probes.signal]);
    port1.on("message", async ({ url, options: probe, binary, reply }: BridgeProbe) => {
      try {
        if (lifetime.signal.aborted) return;
        const request = { ...probe, signal: probeSignal };
        const response = await (binary ? httpGetBytes(url, request) : httpGet(url, request));
        if (lifetime.signal.aborted) return;
        reply.postMessage(probeReply(response, probes.signal.aborted));
      } catch {
        if (!lifetime.signal.aborted) reply.postMessage({ ok: false, error: { kind: "unknown", url, message: "Probe failed" } });
      } finally {
        reply.close();
      }
    });
    try {
      const job: BridgeJob = { id, context, snapshot, transport: port2 };
      const output = await runAnalysisWorker<BridgeReply<Id>>(new URL("./bridge-worker.js", import.meta.url), job,
        { signal, timeoutMs: ANALYSIS_TIME_LIMIT_MS, transferList: [port2] });
      if (output.snapshot) snapshot = output.snapshot;
      return output.result;
    } finally {
      clearTimeout(deadline);
      lifetime.abort();
      port1.close();
      port2.close();
    }
  };
}
