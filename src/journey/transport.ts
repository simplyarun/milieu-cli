import { httpGetBytes, RequestCoordinator } from "../utils/http-client.js";
import { budgets, type ProductTransport, type ProductResponse } from "./contracts.js";
import { isCanonicalPath } from "./scope.js";

const emptyBody = new Uint8Array();

/** One transport per attempt or independent control. Only receives executor-approved URLs. */
export function createProductTransport(maxRequests: number = budgets.productGets): ProductTransport {
  const coordinator = new RequestCoordinator(1, maxRequests);
  const dnsCache = new Map<string, readonly string[]>();
  return async (url, signal): Promise<ProductResponse> => {
    const empty = { mediaType: "", body: emptyBody };
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
        !isCanonicalPath(url.pathname) || url.href !== url.origin + url.pathname) {
      return { ...empty, status: null, code: "SCOPE_DENIED" };
    }
    const result = await httpGetBytes(url.href, {
      coordinator, dnsCache, signal, timeout: budgets.productMs, maxBodyBytes: budgets.responseBytes,
      maxRedirects: 0, retry: false, publicProductRead: true,
    });
    if (result.ok) {
      return { status: result.status, mediaType: result.headers["content-type"] ?? "", body: result.body };
    }
    const { kind, statusCode } = result.error;
    const status = statusCode ?? null;
    let code: ProductResponse["code"];
    if (signal.aborted) code = signal.reason?.name === "TimeoutError" ? "TARGET_TIMEOUT" : "CANCELLED";
    else if (kind === "timeout") code = "TARGET_TIMEOUT";
    else if (status !== null && status >= 300 && status < 400) code = "REDIRECT_BLOCKED";
    else if (status === 429) code = "TARGET_RATE_LIMIT";
    else if (kind === "bot_protected") code = "BOT_BLOCKED";
    else if (kind === "ssrf_blocked") code = "SCOPE_DENIED";
    else if (kind === "request_budget_exhausted") code = "BUDGET_EXHAUSTED";
    else if (status !== null && status >= 200 && status < 300) code = "INCOMPLETE_BODY";
    else if (kind !== "http_error" || status === null) code = "TARGET_UNAVAILABLE";
    return { ...empty, status, ...(code && { code }) };
  };
}
