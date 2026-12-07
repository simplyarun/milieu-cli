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
  /** Normalized media type of a response refused for its size, when supplied. */
  contentType?: string;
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
   * Status, headers and captured body for a 4xx/5xx or bot-protection response.
   * A POST answered by 3xx also includes its status and headers, with an empty body. Absent for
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

const MIME_ESSENCE = /^[\w!#$%&'*+.^`|~-]+\/[\w!#$%&'*+.^`|~-]+$/;

/** Last valid media type when the client combined repeated fields. Quoted parameters may contain commas. */
export function mediaType(headers?: Readonly<Record<string, string>>): string {
  const header = headers?.["content-type"];
  if (!header) return "";
  let start = 0, quoted = false, last = "";
  for (let i = 0; i <= header.length; i++) {
    const char = header[i];
    if (char === "\\" && quoted) i++;
    else if (char === '"') quoted = !quoted;
    else if ((!quoted && char === ",") || i === header.length) {
      const type = header.slice(start, i).split(";", 1)[0].trim();
      if (MIME_ESSENCE.test(type)) last = type.toLowerCase();
      start = i + 1;
    }
  }
  return last;
}

export function isHtmlMediaType(type: string): boolean {
  return type === "text/html" || type === "application/xhtml+xml";
}

export function isMarkdownMediaType(type: string): boolean {
  return type === "text/markdown" || type === "text/x-markdown";
}
