import type { HttpFailure, HttpSuccess, SharedState } from "./types.js";

/**
 * Containers one snapshot may hold. The walk tracks each in a table that is a single allocation and doubles as it
 * fills. A worker that could not grow it near its heap limit ended the whole process, not only itself.
 */
const SNAPSHOT_MAX_CONTAINERS = 300_000;

/** Account for a plain-data graph before V8 allocates its serialization buffer outside the worker heap.
 * The report is consumed as JSON, where each occurrence is written in full. Snapshots preserve object identity.
 */
export function fitsBridgeOutput(value: unknown, budget: number, preserveReferences: boolean): boolean {
  const seen = preserveReferences ? new WeakSet<object>() : undefined;
  let tracked = 0;
  // A snapshot is charged near what V8 writes: Latin-1 text at one byte per character, any number as a double, and a
  // tag with a few length bytes around each value. V8 can hold Latin-1 text in two bytes per character, which is not
  // observable here, so the charge can be up to half the written size. The serialized size stays authoritative.
  const text = (item: string) => preserveReferences && !/[^\x00-\xff]/.test(item) ? item.length : 2 * item.length;
  const node = (item: unknown) => !preserveReferences ? 16
    : typeof item === "number" ? 10 : typeof item === "string" ? 6 : typeof item === "object" && item !== null ? 12 : 1;
  function visit(item: unknown, depth: number): boolean {
    budget -= node(item);
    if (budget < 0 || depth > 256) return false;
    if (typeof item === "string") {
      budget -= text(item);
      return budget >= 0;
    }
    if (item == null || typeof item === "boolean" || typeof item === "number") return true;
    if (typeof item !== "object") return false;
    if (seen) {
      if (seen.has(item)) return true;
      if (++tracked > SNAPSHOT_MAX_CONTAINERS) return false;
      seen.add(item);
    }
    if (Array.isArray(item)) {
      for (const child of item) if (!visit(child, depth + 1)) return false;
      return true;
    }
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== Object.prototype) return false;
    for (const key of Object.keys(item)) {
      budget -= (preserveReferences ? 6 : 8) + text(key);
      if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false;
    }
    return true;
  }
  return visit(value, 0);
}

/**
 * The bodies shared evidence names twice: on their own, and in the response they arrived in. V8 writes a string once
 * for each name and rebuilds each as its own copy, so a 5 MiB homepage with one character outside Latin-1 reached
 * every later bridge as 20 MB, and four such documents were more evidence than a snapshot may hold.
 */
const REPEATED = [["pageBody", "pageResponse"], ["llmsTxtBody", "rootLlmsResponse"]] as const;

/** Shared evidence as it crosses to the next bridge: a response whose body is named beside it crosses without it. */
export function packEvidence(shared: SharedState): SharedState {
  const packed = { ...shared };
  for (const [body, response] of REPEATED) {
    const held = packed[response];
    if (held?.ok && held.body === packed[body]) packed[response] = { ...held, body: undefined } as unknown as HttpSuccess;
  }
  return packed;
}

/** The evidence a bridge receives, with each such response given its body back. */
export function unpackEvidence(shared: SharedState): SharedState {
  for (const [body, response] of REPEATED) {
    const held = shared[response];
    if (held?.ok && held.body === undefined) held.body = shared[body]!;
  }
  return shared;
}

/** A probe request too large to post fails on its own, as a request that was never sent. */
export function oversizedProbe(url: string, options: unknown): HttpFailure | undefined {
  if (fitsBridgeOutput({ url, options }, 64 * 1024, false)) return undefined;
  // The caller may record the failed URL, so it gets a bounded copy.
  return { ok: false, error: { kind: "unknown", message: "Probe exceeds the analysis output limit", url: url.slice(0, 2048) } };
}
