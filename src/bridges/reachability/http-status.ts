import type { Check, HttpErrorKind, HttpResponse } from "../../core/types.js";

const TRANSPORT_FAILURES = new Set<HttpErrorKind>(["timeout", "dns", "connection_refused", "network_error", "ssl_error", "ssrf_blocked"]);

/** Only the requested URL can establish its own unreachability. A redirect proves that it answered. */
export function transportFailureAt(response: HttpResponse, requestedUrl: string): HttpErrorKind | undefined {
  if (response.ok || response.response || response.error.statusCode !== undefined ||
      !TRANSPORT_FAILURES.has(response.error.kind)) return undefined;
  return URL.parse(response.error.url)?.href === new URL(requestedUrl).href ? response.error.kind : undefined;
}

/**
 * Check HTTP status from a pre-fetched page response.
 * Does NOT make any HTTP calls -- takes the already-fetched response.
 */
export function checkHttpStatus(pageResponse: HttpResponse): Check {
  const id = "http_status";
  const label = "HTTP Status";

  if (pageResponse.ok) {
    const { status, redirects, url } = pageResponse;

    const data =
      redirects.length > 0
        ? { statusCode: status, redirects, finalUrl: url }
        : { statusCode: status };

    if (pageResponse.bodyIncomplete || status === 206 || pageResponse.headers["content-range"] !== undefined) {
      return { id, label, status: "partial", detail: `HTTP ${status}, partial response body`, data };
    }

    if (status >= 200 && status < 300) {
      return {
        id,
        label,
        status: "pass",
        detail: `HTTP ${status} OK`,
        data,
      };
    }

    // Redirect status with ok:true (unusual since httpGet follows redirects)
    if (status >= 300 && status < 400) {
      return {
        id,
        label,
        status: "partial",
        detail: `HTTP ${status} redirect`,
        data,
      };
    }

    // Shouldn't reach here with ok:true, but handle gracefully
    return {
      id,
      label,
      status: "pass",
      detail: `HTTP ${status}`,
      data,
    };
  }

  // Failure cases
  const { kind, message, statusCode } = pageResponse.error;

  switch (kind) {
    case "body_too_large":
      return { id, label, status: "partial", detail: "Response too large to inspect", data: { statusCode, errorKind: kind } };

    case "bot_protected":
      return {
        id,
        label,
        status: "fail",
        detail: "Bot protection detected",
        data: { statusCode, errorKind: kind },
      };

    case "timeout":
      return {
        id,
        label,
        status: "fail",
        detail: "Request timed out",
        data: { errorKind: kind },
      };

    case "http_error":
      return {
        id,
        label,
        status: "fail",
        detail: statusCode ? `HTTP ${statusCode}` : message,
        data: { statusCode, errorKind: kind },
      };

    case "ssrf_blocked":
      return { id, label, status: "error", detail: message, data: { errorKind: kind } };

    case "request_budget_exhausted":
      return {
        id,
        label,
        status: "error",
        detail: "HTTP status probe skipped: scan request budget exhausted",
      };

    default:
      return {
        id,
        label,
        status: "fail",
        detail: message,
      };
  }
}
