import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { budgets } from "./contracts.js";
import { resolveDocsLink } from "./scope.js";

type Node = DefaultTreeAdapterTypes.Node;
const omitted = new Set(["script", "style", "template", "form", "head"]);
const blocks = new Set([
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
  let text = source;
  if (mediaType === "text/html") {
    const pieces: string[] = [];
    const stack: Array<Node | string> = [parse(source)];
    while (stack.length) {
      const node = stack.pop()!;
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
          stack.push(" ");
        }
        if (node.tagName === "a" && paths.size < budgets.links) {
          const href = node.attrs.find((a) => a.name === "href")?.value;
          const path = href && resolveDocsLink(href, pageUrl.href, pageUrl.origin, prefixes);
          if (path && redact(path) === path) paths.add(path);
        }
      }
      if ("childNodes" in node)
        for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]);
    }
    text = pieces.join("");
  }
  return { original: normalize(text), text: redact(normalize(redact(text))), paths: [...paths] };
}
