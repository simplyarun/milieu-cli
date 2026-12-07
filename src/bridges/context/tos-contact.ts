import type { DefaultTreeAdapterTypes } from "parse5";
import { htmlElements } from "../../utils/html.js";
import { documentBase, parseReference } from "../../utils/url.js";
import { securityContact } from "../standards/well-known.js";
import { relatedHost } from "../separation/published-routes.js";
import type { Check } from "../../core/types.js";
import { openApiServerUrl, type ParsedOpenApiSpec } from "../schema/oas-types.js";

const TERMS_PATH = /\/(?:terms|tos)(?=[-/.]|$)/i;

function webUrl(href: string, base?: string): URL | undefined {
  if (!href.trim() || href.startsWith("#")) return;
  const url = parseReference(href, base);
  if (url?.protocol === "https:" || url?.protocol === "http:") return url;
}

export function extractTosUrl(text: string, siteUrl: string): string | null {
  const site = new URL(siteUrl);
  for (const [raw] of text.matchAll(/https?:\/\/[^\s<>"'()\]]+/gi)) {
    // Starting only at the first character of a run keeps a long inner run of punctuation linear.
    const url = webUrl(raw.replace(/(?<![.,;:!?)}\]])[.,;:!?)}\]]+$/, ""));
    if (url && relatedHost(url, site) && TERMS_PATH.test(url.pathname)) return url.href;
  }
  return null;
}

export function extractTosUrlFromHtml(html: string | Iterable<DefaultTreeAdapterTypes.Element>, baseUrl: string, siteUrl = baseUrl): string | null {
  const site = new URL(siteUrl);
  // A link left open is rebuilt in every later paragraph: judge each reference once, not once per copy. Only whether
  // it resolves is kept. Under a long base every resolved URL is as long, and a page of them outgrows the bridge's heap.
  const resolves = new Map<string, boolean>();
  // The first <base> applies to the whole document, including anchors that precede it.
  let base: string | null | undefined;
  const anchors = [];
  for (const element of typeof html === "string" ? htmlElements(html) : html) {
    const href = element.attrs.find(a => a.name === "href")?.value;
    if (element.tagName === "base" && href !== undefined && base === undefined) base = documentBase(href, baseUrl);
    if (element.tagName === "a") anchors.push(element);
  }
  // Under a base the scan cannot use (null), only an absolute link resolves.
  const resolve = (href: string) => {
    const url = webUrl(href, base === null ? undefined : base ?? baseUrl);
    return url && relatedHost(url, site) ? url : undefined;
  };
  for (const element of anchors) {
    const href = element.attrs.find(a => a.name === "href")?.value ?? "";
    if (!resolves.has(href)) {
      const url = resolve(href);
      if (url && TERMS_PATH.test(url.pathname)) return url.href;
      resolves.set(href, url !== undefined);
    }
    if (!resolves.get(href)) continue;
    const stack = element.childNodes.slice().reverse();
    const text: string[] = [];
    while (stack.length) {
      const node = stack.pop()!;
      if ("value" in node) text.push(node.value);
      else if ("childNodes" in node) {
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
      }
    }
    if (!/^terms(?: of (?:service|use)| (?:&|and) conditions)?$/i.test(text.join("").replace(/\s+/g, " ").trim())) continue;
    const url = resolve(href);
    if (url) return url.href;
  }
  return null;
}

export function checkTosUrl(
  spec: ParsedOpenApiSpec | undefined,
  llmsTxtBody: string | null,
  pageBody: string | null,
  pageUrl: string,
  { siteUrl = pageUrl, documentUrl, pageTermsUrl }: {
    siteUrl?: string;
    documentUrl?: string;
    /** The link Standards read from the page. Given, the page is not parsed here. */
    pageTermsUrl?: string | null;
  } = {},
): Check {
  const id = "context_tos_url";
  const label = "Terms of Service URL";
  const specTos = spec?.info?.termsOfService;
  function found(link: string, source: "spec" | "llms.txt" | "page"): Check {
    const status = source === "spec" ? "pass" : "partial";
    // A clipped URL could point to a different resource. Keep the finding and omit the value.
    if (link.length > 2048) return { id, label, status, detail: `Terms of Service URL found in ${source} (URL exceeds display limit)`,
      data: { source, url: null, urlOmitted: true } };
    return { id, label, status, detail: `Terms of Service URL found in ${source}: ${link}`, data: { source, url: link } };
  }
  if (typeof specTos === "string" && specTos.trim()) {
    let base: string | undefined;
    if (typeof spec?.openapi === "string") {
      base = documentUrl;
      if (spec.openapi.startsWith("3.0.")) {
        const server = Array.isArray(spec.servers) && spec.servers.length ? openApiServerUrl(spec.servers[0]) : "/";
        base = server ? webUrl(server, documentUrl)?.href : undefined;
      }
    }
    const url = parseReference(specTos, base);
    if (url?.protocol === "https:" || url?.protocol === "http:") return found(url.href, "spec");
  }
  if (llmsTxtBody) {
    const link = extractTosUrl(llmsTxtBody, siteUrl);
    if (link) return found(link, "llms.txt");
  }
  const pageLink = pageTermsUrl !== undefined ? pageTermsUrl : pageBody ? extractTosUrlFromHtml(pageBody, pageUrl, siteUrl) : null;
  if (pageLink) return found(pageLink, "page");
  return { id, label, status: "fail", detail: "No Terms of Service URL found", data: { source: null, url: null } };
}

// As with the Terms URL, a clipped contact could name a different recipient. Keep the finding and omit the value.
const omit = (value: string | null) => value !== null && value.length > 2048;

/**
 * What the contact check reports of a security.txt: its first usable Contact URI. Standards reads this from the
 * file, which can be megabytes, so that no later bridge holds the file for one line of it.
 */
export function securityTxtContact(securityTxt: string): Pick<Check, "detail" | "data"> | null {
  const contactValue = securityContact(securityTxt);
  if (!contactValue) return null;
  const mailto = contactValue.protocol === "mailto:";
  const stored = mailto ? contactValue.pathname : contactValue.href;
  // An address is cut from its URI, and V8 keeps the whole of a string for a piece of it: megabytes, under a long
  // query. The address kept is a copy.
  const data = omit(stored) ? { email: null, url: null, ...(mailto ? { emailOmitted: true } : { urlOmitted: true }) }
    : mailto ? { email: (" " + stored).slice(1), url: null } : { email: null, url: stored };
  // The detail prints the whole URI, and a mailto query or fragment is no part of the stored address.
  const detail = omit(contactValue.href) ? "Contact info found in security.txt (URI exceeds display limit)"
    : `Contact info found in security.txt: ${contactValue}`;
  return { detail, data };
}

export function checkContactInfo(
  spec: ParsedOpenApiSpec | undefined,
  /** The file's text, or what Standards read from it. */
  securityTxt: string | Pick<Check, "detail" | "data"> | null,
): Check {
  const id = "context_contact_info";
  const label = "Contact Info";
  const contact = spec?.info?.contact;
  const email = typeof contact?.email === "string" && contact.email.trim() !== "" ? contact.email : null;
  const url = typeof contact?.url === "string" && contact.url.trim() !== "" ? contact.url : null;
  if (email || url) {
    const parts: string[] = [];
    if (email) parts.push(omit(email) ? "email (exceeds display limit)" : `email: ${email}`);
    if (url) parts.push(omit(url) ? "url (exceeds display limit)" : `url: ${url}`);
    const data = { email: omit(email) ? null : email, ...(omit(email) && { emailOmitted: true }),
      url: omit(url) ? null : url, ...(omit(url) && { urlOmitted: true }) };
    return { id, label, status: "pass", detail: `Contact info found in spec: ${parts.join(", ")}`, data };
  }
  const published = typeof securityTxt === "string" ? securityTxtContact(securityTxt) : securityTxt;
  if (published) return { id, label, status: "partial", ...published };
  return { id, label, status: "fail", detail: "No contact info found", data: { email: null, url: null } };
}
