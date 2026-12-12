import type { Check, HttpErrorKind } from "../../core/types.js";
import { transportFailureAt } from "./http-status.js";
import { httpGet } from "../../utils/http-client.js";

export interface HttpsCheckResult {
  check: Check;
  abort: boolean;
  abortReason?: string;
  transportFailure?: HttpErrorKind;
}

const ABORT_ERRORS = new Set(["dns", "connection_refused", "ssl_error", "ssrf_blocked"]);

/**
 * Check HTTPS availability via HEAD request to https://<domain>.
 *
 * Any response (even 4xx/5xx) means HTTPS works.
 * A policy block or transport error without TLS evidence leaves HTTPS unmeasured.
 */
export async function checkHttps(
  domain: string,
  timeout?: number,
): Promise<HttpsCheckResult> {
  const url = "https://" + domain;
  const result = await httpGet(url, {
    method: "HEAD",
    maxRedirects: 0,
    timeout,
  });

  if (result.ok || result.response || result.error.kind === "http_error" || result.error.statusCode !== undefined) {
    return {
      check: {
        id: "https_available",
        label: "HTTPS Available",
        status: "pass",
        detail: "HTTPS connection successful",
      },
      abort: false,
    };
  }

  const { kind, message } = result.error;

  // A denied probe says nothing about connectivity — never abort on it.
  if (kind === "request_budget_exhausted") {
    return {
      check: {
        id: "https_available",
        label: "HTTPS Available",
        status: "error",
        detail: "HTTPS probe skipped: scan request budget exhausted",
      },
      abort: false,
    };
  }

  const abort = ABORT_ERRORS.has(kind);

  return {
    check: {
      id: "https_available",
      label: "HTTPS Available",
      status: kind === "ssl_error" ? "fail" : "error",
      detail: kind === "ssrf_blocked" ? "HTTPS probe blocked before TLS: " + message : message,
    },
    abort,
    abortReason: abort ? kind : undefined,
    transportFailure: transportFailureAt(result, url),
  };
}
