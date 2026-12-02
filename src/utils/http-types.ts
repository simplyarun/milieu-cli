// === HTTP Error Types ===

/** Transport and HTTP failure classifications */
export type HttpErrorKind =
  | "dns"
  | "cancelled"
  | "timeout"
  | "ssrf_blocked"
  | "http_error"
  | "bot_protected"
  | "connection_refused"
  | "network_error"
  | "ssl_error"
  | "body_too_large"
  | "request_budget_exhausted"
  | "unknown";

/** HTTP error with discriminated kind field */
export interface HttpError {
  kind: HttpErrorKind;
  message: string;
  statusCode?: number;
  url: string;
}

/** HTTP success response */
export interface HttpSuccess {
  /** The text body was truncated or interrupted before its end. */
  bodyIncomplete?: true;
  ok: true;
  url: string;
  status: number;
  headers: Record<string, string>;
  body: string;
  redirects: string[];
  durationMs: number;
}

/** HTTP failure response */
export interface HttpFailure {
  ok: false;
  error: HttpError;
  /**
   * The HTTP response, present only when the failure IS one — a 4xx/5xx
   * (`http_error`) or bot-protection (`bot_protected`). Absent for
   * network-level failures (dns, timeout, ssrf_blocked, connection_refused,
   * ssl_error, body_too_large, request_budget_exhausted).
   *
   * Checks that grade a *rejection* rather than an absence — auth legibility
   * (401/403 quality) and rate limits (headers on any response) — read this
   * instead of treating every non-2xx as "unreachable".
   */
  response?: Pick<HttpSuccess, "status" | "headers" | "body" | "bodyIncomplete">;
}

/** Discriminated union for HTTP responses */
export type HttpResponse = HttpSuccess | HttpFailure;

/** Lowercase media type without optional parameters. Header names from the client are lowercase. */
export function mediaType(headers?: Readonly<Record<string, string>>): string {
  return headers?.["content-type"]?.split(";", 1)[0].trim().toLowerCase() ?? "";
}

export function isHtmlMediaType(type: string): boolean {
  return type === "text/html" || type === "application/xhtml+xml";
}

export function isMarkdownMediaType(type: string): boolean {
  return type === "text/markdown" || type === "text/x-markdown";
}
