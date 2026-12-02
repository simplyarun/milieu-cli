import type { Check, ScanContext } from "../../core/types.js";
import { observeProbe, readProbe, type ProbeCache } from "./probe.js";

const RATE_LIMIT_HEADERS = ["ratelimit", "ratelimit-policy", "ratelimit-limit", "x-ratelimit-limit", "x-rate-limit-limit",
  "ratelimit-remaining", "ratelimit-reset", "x-ratelimit-remaining", "x-ratelimit-reset", "x-rate-limit-remaining", "x-rate-limit-reset"];
const RETRY_AFTER = "retry-after";

const id = "context_rate_limit_headers";
const label = "Rate Limit Headers";

export async function checkRateLimitHeaders(ctx: ScanContext, cache?: ProbeCache): Promise<{ check: Check; headers: Record<string, string> }> {
  const probeResult = await readProbe(ctx, "rate", cache);
  if (!probeResult) {
    const check: Check = { id, label, status: "error", detail: "OpenAPI inspection exceeded its work limit during probe selection",
      data: { measurement: "unmeasured", measured: false } };
    return { check, headers: {} };
  }
  const { selected, result } = probeResult;
  const { data, response, attributable, html } = observeProbe(selected, result);
  const { httpStatus } = data;
  const eligible = result.ok || ((!result.ok && result.error.kind === "http_error") && (httpStatus === 401 || httpStatus === 403)) || httpStatus === 429;

  let headers: Record<string, string> = {};
  if (attributable && !html && eligible && response) {
    headers = response.headers;
    const limit = RATE_LIMIT_HEADERS.find(name => response.headers[name]?.trim());
    const headerFound = limit ?? (response.headers[RETRY_AFTER]?.trim() ? RETRY_AFTER : null);
    if (headerFound || (selected.probeSource === "operation" && httpStatus !== 401 && httpStatus !== 403)) {
      return { headers, check: { id, label, status: limit ? "pass" : headerFound ? "partial" : "fail",
        detail: headerFound ? `Rate-limit header observed: ${headerFound}` : "No rate-limit headers found in response",
        data: { ...data, headerFound, measurement: "measured", measured: true },
      } };
    }
  }
  return { headers, check: { id, label, status: "error",
    detail: `Rate-limit guidance could not be measured for the selected GET (${httpStatus === null ? "no HTTP response" : `HTTP ${httpStatus}`})`,
    data: { ...data, headerFound: null, measurement: "unmeasured", measured: false, ...(!result.ok && { errorKind: result.error.kind }) },
  } };
}
