import { htmlElements } from "../../utils/html.js";
import { parseReference } from "../../utils/url.js";
import { securityContact } from "../standards/well-known.js";
import type { Check } from "../../core/types.js";
import type { ParsedOpenApiSpec } from "../schema/oas-types.js";

const TERMS_PATH = /\/(?:terms|tos)(?=[-/.]|$)/i;

function webUrl(href: string, base?: string): URL | undefined {
  if (!href.trim() || href.startsWith("#")) return;
  const url = parseReference(href, base);
  if (url?.protocol === "https:" || url?.protocol === "http:") return url;
}

export function extractTosUrl(text: string): string | null {
  for (const [raw] of text.matchAll(/https?:\/\/[^\s<>"'()\]]+/gi)) {
    // Starting only at the first character of a run keeps a long inner run of punctuation linear.
    const url = webUrl(raw.replace(/(?<![.,;:!?)}\]])[.,;:!?)}\]]+$/, ""));
    if (url && TERMS_PATH.test(url.pathname)) return url.href;
  }
  return null;
}

export function extractTosUrlFromHtml(html: string, baseUrl: string): string | null {
  // A link left open is rebuilt in every later paragraph: resolve each reference once, not once per copy.
  const resolved = new Map<string, URL | undefined>();
  for (const element of htmlElements(html)) {
    if (element.tagName !== "a") continue;
    const href = element.attrs.find(a => a.name === "href")?.value ?? "";
    if (!resolved.has(href)) resolved.set(href, webUrl(href, baseUrl));
    const url = resolved.get(href);
    if (!url) continue;
    if (TERMS_PATH.test(url.pathname)) return url.href;
    const stack = element.childNodes.slice().reverse();
    const text: string[] = [];
    while (stack.length) {
      const node = stack.pop()!;
      if ("value" in node) text.push(node.value);
      else if ("childNodes" in node) {
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
      }
    }
    if (/^terms(?: of (?:service|use)| (?:&|and) conditions)?$/i.test(text.join("").trim())) return url.href;
  }
  return null;
}

export function checkTosUrl(
  spec: ParsedOpenApiSpec | undefined,
  llmsTxtBody: string | null,
  pageBody: string | null,
  baseUrl: string,
): Check {
  const id = "context_tos_url";
  const label = "Terms of Service URL";
  const specTos = spec?.info?.termsOfService;
  const url = typeof specTos === "string" ? parseReference(specTos) : null;
  function found(link: string, source: "spec" | "llms.txt" | "page"): Check {
    const status = source === "spec" ? "pass" : "partial";
    // A clipped URL could point to a different resource. Keep the finding and omit the value.
    if (link.length > 2048) return { id, label, status, detail: `Terms of Service URL found in ${source} (URL exceeds display limit)`,
      data: { source, url: null, urlOmitted: true } };
    return { id, label, status, detail: `Terms of Service URL found in ${source}: ${link}`, data: { source, url: link } };
  }
  if (typeof specTos === "string" && (url?.protocol === "https:" || url?.protocol === "http:")) return found(specTos, "spec");
  if (llmsTxtBody) {
    const link = extractTosUrl(llmsTxtBody);
    if (link) return found(link, "llms.txt");
  }
  if (pageBody) {
    const link = extractTosUrlFromHtml(pageBody, baseUrl);
    if (link) return found(link, "page");
  }
  return { id, label, status: "fail", detail: "No Terms of Service URL found", data: { source: null, url: null } };
}

export function checkContactInfo(
  spec: ParsedOpenApiSpec | undefined,
  securityTxtBody: string | null,
): Check {
  const id = "context_contact_info";
  const label = "Contact Info";
  const contact = spec?.info?.contact;
  const email = typeof contact?.email === "string" && contact.email.trim() !== "" ? contact.email : null;
  const url = typeof contact?.url === "string" && contact.url.trim() !== "" ? contact.url : null;
  if (email || url) {
    const parts: string[] = [];
    if (email) parts.push(`email: ${email}`);
    if (url) parts.push(`url: ${url}`);
    return { id, label, status: "pass", detail: `Contact info found in spec: ${parts.join(", ")}`, data: { email, url } };
  }
  if (securityTxtBody) {
    const contactValue = securityContact(securityTxtBody);
    if (contactValue) {
      return { id, label, status: "partial", detail: `Contact info found in security.txt: ${contactValue}`, data: contactValue.protocol === "mailto:" ? { email: contactValue.pathname, url: null } : { email: null, url: contactValue.href } };
    }
  }
  return { id, label, status: "fail", detail: "No contact info found", data: { email: null, url: null } };
}
