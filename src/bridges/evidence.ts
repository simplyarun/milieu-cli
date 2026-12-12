import type { HttpResponse, SharedState } from "../core/types.js";

/** A denied, transient, or incomplete read cannot establish absence. */
export function unmeasured(response: HttpResponse): boolean {
  if (response.ok) return response.bodyIncomplete === true || response.status === 206 || response.headers["content-range"] !== undefined;
  const status = response.response?.status ?? response.error.statusCode;
  return response.error.kind !== "http_error" || !status || status === 401 || status === 403 ||
    status === 408 || status === 429 || status >= 500;
}

export function authDenied(response: HttpResponse): boolean {
  return !response.ok && response.error.kind === "http_error" &&
    (response.error.statusCode === 401 || response.error.statusCode === 403);
}

/** A conventional path behind a site-wide authentication gate proves nothing about the endpoint. */
export function missingControl(response: HttpResponse): boolean {
  return !response.ok && response.error.kind === "http_error" &&
    (response.error.statusCode === 404 || response.error.statusCode === 410);
}

export function incompleteHomepage(shared: SharedState): boolean {
  return shared.pageBody === undefined || (!!shared.pageResponse && unmeasured(shared.pageResponse));
}

/** Absent contracts count against readiness. Unread contracts cannot establish absence. */
export function contractEvidence(shared: SharedState) {
  const spec = shared.openApiDetected === true ? shared.openApiSpec ?? undefined : undefined;
  const unread = spec === undefined && !!(shared.openApiDiscoveryIncomplete || shared.openApiDetected);
  return { spec, unread };
}
