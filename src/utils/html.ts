import { defaultTreeAdapter, parse, type DefaultTreeAdapterTypes } from "parse5";
import type { HttpResponse } from "./http-types.js";

/**
 * Parse memory follows created nodes, not input bytes: misnested formatting markup clones every open
 * formatting element per paragraph, so a 28 KB body can build two million elements.
 */
export const MAX_HTML_NODES = 200_000;
/**
 * parse5 work for each formatting element it inserts grows with the distinct formatting elements open above it
 * (other ancestors cost nothing). Charging every insertion one plus its formatting ancestors over-estimates that
 * for repeated or non-formatting markup. Every copy parse5 makes of a formatting element shares its start tag's
 * attribute list: the adoption agency sorts and hashes the whole list again for each copy, and every reader of the
 * tree scans it once per copy, so a copy is charged for its attributes. These counters cover tree construction.
 */
export const MAX_HTML_NESTING = 20_000_000;
export const HTML_LIMIT_DETAIL = "markup exceeds the parser's inspection limit";
const FORMATTING = new Set(["a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike", "strong", "tt", "u"]);

export class HtmlLimitError extends Error {
  constructor() { super("HTML " + HTML_LIMIT_DETAIL); }
}

export function parseHtml(html: string, maxNodes = MAX_HTML_NODES, maxNesting = MAX_HTML_NESTING): DefaultTreeAdapterTypes.Document {
  let nodes = 0, nesting = 0;
  const formatting = new WeakMap<DefaultTreeAdapterTypes.Node, number>();
  const count = () => { if (++nodes > maxNodes) throw new HtmlLimitError(); };
  const shared = new WeakMap<object, number>();
  const copy = (attrs: { name: string; value: string }[]) => {
    // Only a second element built from one start tag is a copy; the first costs what its bytes cost to tokenize.
    const weight = shared.get(attrs);
    if (weight === undefined) shared.set(attrs, attrs.reduce((sum, { name, value }) => sum + 16 + name.length + value.length, 0));
    else if ((nesting += weight) > maxNesting) throw new HtmlLimitError();
  };
  const nest = (parent: DefaultTreeAdapterTypes.ParentNode, child: DefaultTreeAdapterTypes.ChildNode) => {
    // The adoption agency fills a recreated element before attaching it; its children are charged once it has a place.
    const above = "tagName" in parent ? formatting.get(parent) : 0;
    if (above === undefined) return;
    const placed = formatting.has(child);
    formatting.set(child, above + ("tagName" in child && FORMATTING.has(child.tagName) ? 1 : 0));
    if ((nesting += above + 1) > maxNesting) throw new HtmlLimitError();
    if (!placed && "childNodes" in child) for (const node of child.childNodes) if (!formatting.has(node)) nest(child, node);
  };
  return parse(html, { treeAdapter: { ...defaultTreeAdapter,
    createElement: (...args) => (count(), FORMATTING.has(args[0]) && copy(args[2]), defaultTreeAdapter.createElement(...args)),
    createCommentNode: data => (count(), defaultTreeAdapter.createCommentNode(data)),
    appendChild: (parent, child) => (nest(parent, child), defaultTreeAdapter.appendChild(parent, child)),
    insertBefore: (parent, child, ref) => (nest(parent, child), defaultTreeAdapter.insertBefore(parent, child, ref)),
  } });
}

/** A body over the node or formatting-nesting limit reaches no parser and reads as an incomplete representation. */
export function inspectableHtml<T extends HttpResponse>(response: T): T {
  if (!response.ok) return response;
  try { parseHtml(response.body); }
  catch (error) {
    if (error instanceof HtmlLimitError) return { ...response, body: "", bodyIncomplete: true } as T;
    throw error;
  }
  return response;
}

/** HTML elements in document order, excluding inert template and noscript contents. */
export function* htmlElements(html: string): Generator<DefaultTreeAdapterTypes.Element> {
  const nodes = parseHtml(html).childNodes.slice().reverse();
  while (nodes.length) {
    const node = nodes.pop()!;
    if (!("tagName" in node) || node.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
    if (node.tagName === "template" || node.tagName === "noscript") continue;
    yield node;
    for (let i = node.childNodes.length - 1; i >= 0; i--) nodes.push(node.childNodes[i]);
  }
}

export function looksLikeHtml(body: string): boolean {
  const sample = body.trimStart().slice(0, 2048).replace(/^(?:<!--[\s\S]*?-->\s*)+/, "");
  // READMEs often place a centered HTML banner before their first Markdown heading.
  const banner = /^<(p|div)\b/i.exec(sample);
  if (banner) {
    const closing = "</" + banner[1].toLowerCase() + ">";
    const close = sample.toLowerCase().indexOf(closing);
    if (close >= 0 && /^[ \t]*\r?\n\s*#{1,6}[ \t]+\S/.test(sample.slice(close + closing.length))) return false;
  }
  return /^(?:<!doctype\s+html|<(?:html|head|body|div|main|p|section|article|title|h[1-6])\b)/i.test(sample);
}
