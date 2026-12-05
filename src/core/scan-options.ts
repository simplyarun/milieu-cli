import type { ScanOptions } from "./types.js";

/** Node timers above this limit fire after 1 ms instead of the requested delay. */
const MAX_TIMEOUT_MS = 2_147_483_647;

export function validateScanOptions(options: ScanOptions): string | undefined {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return "Scan options must be an object";
  }
  for (const key of ["timeout", "deadlineMs"] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS)) {
      return `${key} requires an integer between 1 and ${MAX_TIMEOUT_MS} milliseconds`;
    }
  }
  for (const key of ["maxConcurrency", "maxRequests"] as const) {
    const value = options[key];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      return `${key} requires a positive safe integer`;
    }
  }
  if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) return "signal must be an AbortSignal";
  if (options.registryLookup !== undefined && typeof options.registryLookup !== "boolean") return "registryLookup must be a boolean";
  if (options.onProgress !== undefined && typeof options.onProgress !== "function") return "onProgress must be a function";
}
