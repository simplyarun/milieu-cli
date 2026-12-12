import { parseReference } from "../../utils/url.js";
import { mediaType } from "../../utils/http-types.js";
import { OVERSIZED, readJson } from "../../utils/bounded-json.js";
import { isRecord } from "../../utils/record.js";
import type { Check, ScanContext } from "../../core/types.js";
import { CONTEXT_JSON_SIZE, observeProbe, readProbe, type Probe, type ProbeCache } from "./probe.js";

import { observeOAuth } from "./oauth-metadata.js";

const DOCS_URL_KEYS = ["doc_url", "docs_url", "documentation_url", "help_url", "docs", "documentation", "help", "more_info", "type"];

const id = "context_auth_legibility";
const label = "Auth Legibility";

/** Grade how well a 401/403 rejection guides an unauthenticated agent. */
function gradeRejection(
  response: { status: number; headers: Record<string, string>; body: string },
  probe: Probe,
): Check {
  const signals: string[] = [];
  const contentType = mediaType(response.headers);
  if (response.headers["www-authenticate"]) signals.push("www-authenticate");
  if (contentType === "application/json" || contentType.endsWith("+json")) {
    try {
      const parsed: unknown = readJson(response.body, CONTEXT_JSON_SIZE);
      if (parsed === OVERSIZED) {
        return { id, label, status: "error", detail: "Authentication rejection body too large to inspect",
          data: { ...probe, measurement: "unmeasured", signals: [] } };
      }
      if (isRecord(parsed)) {
        signals.push("json_error_body");
        const fields = [...Object.entries(parsed), ...Object.entries(isRecord(parsed.error) ? parsed.error : {})];
        const webLink = (value: unknown): boolean => {
          if (typeof value !== "string") return false;
          const url = parseReference(value);
          return url?.protocol === "http:" || url?.protocol === "https:";
        };
        const hasDocsUrl = fields.some(([key, value]) => DOCS_URL_KEYS.includes(key.toLowerCase()) && webLink(value)) ||
          (contentType === "application/vnd.api+json" && Array.isArray(parsed.errors) && parsed.errors.some(error => {
            if (!isRecord(error) || !isRecord(error.links)) return false;
            const about = error.links.about;
            return webLink(isRecord(about) ? about.href : about);
          }));
        if (hasDocsUrl) signals.push("docs_url");
      }
    } catch { /* Invalid JSON supplies no structured error evidence. */ }
  }
  const data = { ...probe, measurement: "challenged", httpStatus: response.status, signals };
  if (signals.length >= 3) return { id, label, status: "pass", detail: `API guides unauthenticated agents toward auth: ${signals.join(", ")}`, data };
  if (signals.length >= 1) return { id, label, status: "partial", detail: `API rejects with some guidance (${signals.join(", ")}) but missing: ${["www-authenticate", "json_error_body", "docs_url"].filter((s) => !signals.includes(s)).join(", ")}`, data };
  return { id, label, status: "fail", detail: "API returns opaque rejection with no guidance for agents", data };
}

export async function checkAuthLegibility(ctx: ScanContext, cache?: ProbeCache): Promise<Check> {
  const probeResult = await readProbe(ctx, "auth", cache);
  if (!probeResult) {
    const check: Check = { id, label, status: "error", detail: "OpenAPI inspection exceeded its work limit during probe selection",
      data: { measurement: "unmeasured", measured: false } };
    return check;
  }
  const { selected, result, timeout } = probeResult;
  const { data: probe, attributable, html } = observeProbe(selected, result);
  const { httpStatus } = probe;

  if (!result.ok && attributable && result.error.kind === "http_error" &&
      result.response && (httpStatus === 401 || httpStatus === 403)) {
    const check = gradeRejection(result.response, probe);
    if (probe.probeSource === "protected_operation") {
      const oauth = await observeOAuth(result.response.headers["www-authenticate"] ?? "", probe.probeUrl, timeout);
      if (oauth) check.data = { ...check.data, oauth };
    }
    return check;
  }
  if (result.ok && attributable && !html) {
    return {
      id, label, status: "partial", detail: `Auth probe returned HTTP ${httpStatus} without an authentication challenge`,
      data: { ...probe, measurement: "no_challenge", signals: ["no_auth_required"] },
    };
  }
  return {
    id, label, status: "error",
    detail: `Could not measure authentication guidance for the selected GET (${httpStatus === null ? "no HTTP response" : `HTTP ${httpStatus}`})`,
    data: { ...probe, ...(!result.ok && { errorKind: result.error.kind }), measurement: "unmeasured", signals: [] },
  };
}
