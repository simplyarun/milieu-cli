import { redactReportText } from "../../core/report-privacy.js";
import { looksLikeHtml } from "../../utils/html.js";
import { unmeasured } from "../evidence.js";
import type { Check, HttpFailure, HttpResponse, HttpSuccess } from "../../core/types.js";
import { httpGet } from "../../utils/http-client.js";

export interface LlmsTxtResult {
  check: Check;
  body: string | null;
  response?: HttpResponse;
}

export interface LlmsContentQuality {
  sectionCount: number;
  linkCount: number;
  hasApiReferences: boolean;
  lineCount: number;
  hasSummary: boolean;
}

function failedFile(id: string, label: string, result: HttpFailure): Check {
  const statusCode = result.response?.status ?? result.error.statusCode;
  const measured = result.error.kind === "http_error" && (statusCode === 404 || statusCode === 410);
  const data = { statusCode, errorKind: result.error.kind, measured };
  if (measured) {
    return { id, label, status: "fail", detail: "No " + label + " found", data };
  }
  return { id, label, status: "error", data, detail: result.error.kind === "request_budget_exhausted"
    ? label + " probe skipped: scan request budget exhausted"
    : label + " could not be measured (" + (statusCode ? "HTTP " + statusCode : result.error.kind) + ")" };
}

function rejectedBody(id: string, label: string, result: HttpSuccess): Check | undefined {
  if (unmeasured(result)) return { id, label, status: "error", detail: label + " could not be fully read", data: { measured: false } };
  if (!result.body.trim()) return { id, label, status: "fail", detail: "No " + label + " found", data: { statusCode: result.status, measured: true } };
  if (result.headers["content-type"]?.toLowerCase().includes("html") || looksLikeHtml(result.body)) {
    return { id, label, status: "fail", detail: "No " + label + " found (HTML response)", data: { statusCode: result.status, measured: true } };
  }
}

/**
 * Analyze llms.txt / llms-full.txt content for quality signals.
 */
export function analyzeLlmsContent(body: string): LlmsContentQuality {
  const sectionCount = (body.match(/^##[ \t]+/gm) ?? []).length;
  // Each part excludes "[", so scans from different link starts never overlap.
  const linkCount = (body.match(/\[[^\[\]\n]{1,512}\]\([ \t]*<?[^)\s>\[]{1,2048}>?(?:[ \t][^)\n\[]{0,256})?\)/g) ?? []).length;
  const hasApiReferences =
    /\b(api|endpoint|sdk|developer|integration|webhook|oauth|graphql|rest[ \t]+api)\b/i.test(body);
  const lineCount = body.split("\n").filter((l) => l.trim().length > 0).length;
  return { sectionCount, linkCount, hasApiReferences, lineCount, hasSummary: /^>[ \t]*\S/m.test(body) };
}

/**
 * Check for llms.txt at the domain root.
 *
 * Per llmstxt.org spec: Markdown format, H1 required as first line.
 * Returns pass if H1 present with quality content, partial if file exists
 * but no H1 or lacks structured sections/links, fail if missing.
 */
export async function checkLlmsTxt(
  baseUrl: string,
  timeout?: number,
): Promise<LlmsTxtResult> {
  const response = await httpGet(`${baseUrl}/llms.txt`, { timeout });
  return { ...gradeLlmsIndex(response), response };
}

export function gradeLlmsIndex(result: HttpResponse): LlmsTxtResult {
  const id = "llms_txt";
  const label = "llms.txt";

  if (!result.ok) {
    return { check: failedFile(id, label, result), body: null };
  }
  const rejected = rejectedBody(id, label, result);
  if (rejected) return { check: rejected, body: null };

  const sizeBytes = new TextEncoder().encode(result.body).byteLength;
  const text = result.body.trimStart();
  const newline = text.indexOf("\n");
  const heading = (newline === -1 ? text : text.slice(0, newline)).trimEnd();
  const visible = redactReportText(heading, "firstLine");
  const firstLine = visible.length > 512 ? visible.slice(0, 511) + "…" : visible;

  if (/^#\s+\S/.test(heading)) {
    const quality = analyzeLlmsContent(result.body);

    if (quality.sectionCount === 0 || quality.linkCount === 0) {
      return {
        check: {
          id,
          label,
          status: "partial",
          detail: "llms.txt found but lacks sections or links",
          data: { sizeBytes, firstLine, ...quality },
        },
        body: result.body,
      };
    }

    return {
      check: {
        id,
        label,
        status: "pass",
        detail: `llms.txt found (${sizeBytes} bytes, ${quality.sectionCount} sections, ${quality.linkCount} links)`,
        data: { sizeBytes, firstLine, ...quality },
      },
      body: result.body,
    };
  }

  return {
    check: {
      id,
      label,
      status: "partial",
      detail: "llms.txt found but missing H1 header",
      data: { sizeBytes, firstLine },
    },
    body: result.body,
  };
}

/**
 * Check for llms-full.txt at the domain root.
 *
 * No H1 requirement -- just check for presence and non-empty body.
 * Returns partial if under 500 bytes (~100 words), indicating minimal content.
 */
export async function checkLlmsFullTxt(
  baseUrl: string,
  timeout?: number,
): Promise<Check> {
  const id = "llms_full_txt";
  const label = "llms-full.txt";

  const result = await httpGet(`${baseUrl}/llms-full.txt`, { timeout });

  if (!result.ok) return failedFile(id, label, result);
  const rejected = rejectedBody(id, label, result);
  if (rejected) return rejected;

  const sizeBytes = new TextEncoder().encode(result.body).byteLength;
  const quality = analyzeLlmsContent(result.body);

  if (sizeBytes < 500) {
    return {
      id,
      label,
      status: "partial",
      detail: `llms-full.txt found but minimal (${sizeBytes} bytes)`,
      data: { sizeBytes, ...quality },
    };
  }

  return {
    id,
    label,
    status: "pass",
    detail: `llms-full.txt found (${sizeBytes} bytes)`,
    data: { sizeBytes, ...quality },
  };
}
