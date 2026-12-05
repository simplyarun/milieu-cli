import type { DefaultTreeAdapterTypes } from "parse5";
import { parseHtml } from "../utils/html.js";
import { resolveDocsLink } from "./scope.js";

type Node = DefaultTreeAdapterTypes.Node;
const omitted = new Set(["script", "style", "template", "noscript", "input", "button", "select", "textarea", "head"]);
const blocks = new Set([
  "address", "aside", "caption", "dd", "details", "dl", "dt", "fieldset", "figcaption",
  "figure", "form", "hr", "legend", "summary", "table", "tbody", "tfoot", "th", "thead",
  "p",
  "li",
  "br",
  "div",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "nav",
  "tr",
  "td",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);
export const normalize = (s: string) => s.normalize("NFC").trim().replace(/\s+/gu, " ");

/** Clip by UTF-8 bytes without splitting a code point. */
export function clip(s: string, bytes: number): string {
  const buf = Buffer.from(s);
  if (buf.length <= bytes) return s;
  let end = Math.max(0, bytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.toString("utf8", 0, end);
}
export function readDocument(
  source: string,
  mediaType: string,
  pageUrl: URL,
  prefixes: readonly string[],
  redact: (s: string) => string,
) {
  const paths = new Set<string>();
  const mainPaths = new Set<string>();
  // A link left open is rebuilt in every later paragraph: resolve each reference once, not once per copy.
  const usable = new Map<string, string | null>();
  function addLink(href: string, primary = false) {
    let path = usable.get(href);
    if (path === undefined) {
      path = resolveDocsLink(href, pageUrl.href, pageUrl.origin, prefixes);
      if (path && redact(path) !== path) path = null;
      usable.set(href, path);
    }
    if (path) (primary ? mainPaths : paths).add(path);
  }
  let text = source;
  if (mediaType === "text/html") {
    const pieces: string[] = [];
    const stack: Array<{ node: Node | string; primary: boolean }> = [{ node: parseHtml(source), primary: false }];
    while (stack.length) {
      let { node, primary } = stack.pop()!;
      if (typeof node === "string") {
        pieces.push(node);
        continue;
      }
      if ("value" in node && node.nodeName === "#text") {
        pieces.push(node.value);
        continue;
      }
      if ("tagName" in node) {
        if (omitted.has(node.tagName) || node.attrs.some((a) => a.name === "hidden")) continue;
        if (blocks.has(node.tagName)) {
          pieces.push(" ");
          stack.push({ node: " ", primary });
        }
        primary ||= node.tagName === "main" || node.tagName === "article";
        if (node.tagName === "a") {
          const href = node.attrs.find((a) => a.name === "href")?.value;
          if (href) addLink(href, primary);
        }
      }
      if ("childNodes" in node)
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push({ node: node.childNodes[i], primary });
    }
    text = pieces.join("");
  } else {
    // Both media types are used to serve Markdown. Also recognize bare HTTPS
    // URLs and leading-slash paths in prose. Each destination uses the HTML scope check.
    // Labels and destinations exclude "[", so each character is rescanned by a bounded
    // number of link starts; a linked badge offers its target, not the image.
    const references = /!?\[(?:!\[[^\[\]\n]{0,512}\]\([^\s()\[\]]{1,8192}\)|[^\[\]\n]{0,512})\]\([ \t]*<?([^\s)<>\[]{1,8192})>?(?:[ \t]+"[^"\n]{0,512}")?[ \t]*\)|<(https:\/\/[^\s<>]+)>|\b(https:\/\/[^\s<>"'`()\[\]]+)|(?:^|[\s`])(\/[^\s<>"'`()\[\]]+)/giu;
    for (const match of source.matchAll(references)) {
      if (match[0].startsWith("!")) continue;
      if (match[1] || match[2]) {
        addLink(match[1] ?? match[2]);
      } else {
        const token = match[3] ?? match[4];
        let end = token.length;
        while (end > 0 && ".,!:;?".includes(token[end - 1])) end--;
        addLink(token.slice(0, end));
      }
    }
  }
  return { original: normalize(text), text: redact(normalize(redact(text))), paths: [...new Set([...mainPaths, ...paths])] };
}
