import { parseReference } from "../../utils/url.js";
import { looksLikeHtml } from "../../utils/html.js";
import { unmeasured } from "./probe-evidence.js";
import type { Check } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";

export interface SecurityTxtResult {
  check: Check;
  body: string | null;
}

/** Return the first usable Contact URI in the security policy. */
export function securityContact(body: string): URL | undefined {
  for (const [, raw] of body.matchAll(/^Contact:[ \t]*([^\s]+)[ \t]*\r?$/gim)) {
    const uri = parseReference(raw);
    if (uri && ["mailto:", "tel:", "https:"].includes(uri.protocol) && (uri.hostname || uri.pathname)) return uri;
  }
}

/** RFC 9116 requires a Contact URI and exactly one unexpired Expires timestamp. */
export async function checkSecurityTxt(
  baseUrl: string,
  timeout?: number,
): Promise<SecurityTxtResult> {
  const id = "security_txt";
  const label = "security.txt";

  const result = await httpGet(new URL("/.well-known/security.txt", baseUrl).href, {
    timeout,
  });

  if (!result.ok && result.error.kind === "request_budget_exhausted") {
    return { check: { id, label, status: "error", detail: "security.txt probe skipped: scan request budget exhausted" }, body: null };
  }

  if (unmeasured(result)) return { check: { id, label, status: "error", detail: "security.txt could not be fully measured" }, body: null };

  if (!result.ok || result.body.trim().length === 0) {
    return { check: { id, label, status: "fail", data: { measured: true }, detail: "No security.txt found" }, body: null };
  }

  // Reject soft 404s: servers returning HTML instead of the actual file
  const contentType = (result.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("html") || looksLikeHtml(result.body)) {
    return { check: { id, label, status: "fail", data: { measured: true }, detail: "No security.txt found (HTML response)" }, body: null };
  }

  if ((contentType && contentType.split(";")[0].trim() !== "text/plain") ||
      !/^(?:Contact|Expires|Policy|Canonical|Encryption|Acknowledgments|Preferred-Languages|Hiring|CSAF):/im.test(result.body)) {
    return { check: { id, label, status: "fail", data: { measured: true }, detail: "No security.txt policy found" }, body: null };
  }

  if (securityContact(result.body)) {
    const expires = [...result.body.matchAll(/^Expires:(.*)$/gim)].map(match => match[1].trim());
    const valid = expires.length === 1 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(expires[0]) &&
      Date.parse(expires[0]) > Date.now();
    if (!valid) return { check: { id, label, status: "partial", detail: "security.txt needs one valid future Expires timestamp" }, body: result.body };
    return {
      check: { id, label, status: "pass", detail: "security.txt found with Contact field" },
      body: result.body,
    };
  }

  return {
    check: { id, label, status: "partial", detail: "security.txt found but missing Contact field" },
    body: result.body,
  };
}
