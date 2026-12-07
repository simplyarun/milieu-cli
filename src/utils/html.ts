import { Parser, defaultTreeAdapter, type DefaultTreeAdapterMap, type DefaultTreeAdapterTypes, type Token } from "parse5";
import type { HttpResponse } from "./http-types.js";

/**
 * Parse memory follows created nodes, not input bytes: misnested formatting markup clones every open
 * formatting element per paragraph, so a 28 KB body can build two million elements. An element or a comment counts
 * as one node, an attribute as half and a text node as a quarter, about what each holds beside an element with
 * children: a page of short links is 1.75 nodes a link, at about 570 bytes each.
 */
export const MAX_HTML_NODES = 200_000;
/**
 * parse5 builds the name of a tag or an attribute and the parts of a doctype a character at a time, and V8 keeps
 * such a string as a chain of every step, about 31 bytes a character, until it is copied: four megabytes of names
 * held a worker's whole heap. One tag or doctype may hold this many such characters; an element keeps flat copies.
 */
export const MAX_NAME_CHARS = 262_144;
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

const [TAG, BEFORE, NAME, AFTER, VALUE, BARE, DOUBLE, SINGLE, DOCTYPE] = [0, 1, 2, 3, 4, 5, 6, 7, 8];

/**
 * Whether one tag or doctype holds more than `max` name characters. Where a tag starts depends on the markup before
 * it, so every "<" that could start one is followed as the tokenizer would follow a tag from there, all of them in
 * one pass: each state carries the highest count among the tags that are in it.
 */
export function hasOverlongNames(html: string, max = MAX_NAME_CHARS): boolean {
  const letter = (code: number) => (code | 32) >= 97 && (code | 32) <= 122;
  let counts = new Int32Array(9).fill(-1), next = new Int32Array(9);
  let open = false;
  let start = -1;
  for (let i = 0; i < html.length; i++) {
    if (!open && i > start) {
      i = html.indexOf("<", i);
      if (i < 0) break;
    }
    const code = html.charCodeAt(i);
    const space = code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
    const close = code === 62;
    if (i === start && counts[TAG] < 0) counts[TAG] = 0;
    next.fill(-1);
    open = false;
    for (let state = 0; state < 9; state++) {
      let count = counts[state];
      if (count < 0) continue;
      let to = state;
      if (state === DOUBLE || state === SINGLE) {
        if (code === (state === DOUBLE ? 34 : 39)) to = BEFORE;
      } else if (close) {
        continue;
      } else if (state === DOCTYPE) {
        count++;
      } else if (state === VALUE) {
        if (!space) to = code === 34 ? DOUBLE : code === 39 ? SINGLE : BARE;
      } else if (state === BARE) {
        if (space) to = BEFORE;
      } else if (space) {
        to = state === TAG || state === BEFORE ? BEFORE : AFTER;
      } else if (code === 47) {
        to = BEFORE;
      } else if (code === 61 && (state === NAME || state === AFTER)) {
        to = VALUE;
      } else {
        // The name of the tag, or of an attribute: one that "=" opens outside a name is named for it.
        if (state !== TAG) to = NAME;
        count++;
      }
      if (count > max) return true;
      if (count > next[to]) next[to] = count;
      open = true;
    }
    if (code === 60) {
      const ahead = html.charCodeAt(i + 1);
      if (letter(ahead)) start = i + 1;
      else if (ahead === 47 && letter(html.charCodeAt(i + 2))) start = i + 2;
      else if (ahead === 33 && next[DOCTYPE] < 0 && html.slice(i + 2, i + 9).toLowerCase() === "doctype") {
        next[DOCTYPE] = 0;
        open = true;
      }
    }
    const spare = counts;
    counts = next;
    next = spare;
  }
  return false;
}

/**
 * parse5 holds the text placed directly in a table, a word or a gap at a time, until the next tag, and calls no tree
 * adapter method meanwhile: 2.5 MB of single letters there held a worker's whole heap. So this extends the parser
 * itself, which parse5 exports as internal and package.json pins: `held` is called for each piece after the first.
 */
class TableTextParser extends Parser<DefaultTreeAdapterMap> {
  held = () => {};
  override onCharacter(token: Token.CharacterToken) {
    super.onCharacter(token);
    this.report(token);
  }
  override onWhitespaceCharacter(token: Token.CharacterToken) {
    super.onWhitespaceCharacter(token);
    this.report(token);
  }
  private report(token: Token.CharacterToken) {
    const pending = this.pendingCharacterTokens;
    if (pending.length > 1 && pending[pending.length - 1] === token) this.held();
  }
}

/** parse5 rewrites lone CRs and NULs one character at a time, including inside comments and attributes. */
function hasOverlongControlRun(html: string): boolean {
  if (html.length <= MAX_NAME_CHARS) return false;
  let run = 0;
  for (let i = 0; i < html.length; i++) {
    const code = html.charCodeAt(i);
    if (code === 0 || (code === 13 && html.charCodeAt(i + 1) !== 10)) {
      if (++run > MAX_NAME_CHARS) return true;
    } else run = 0;
  }
  return false;
}

export function parseHtml(html: string, maxNodes = MAX_HTML_NODES, maxNesting = MAX_HTML_NESTING): DefaultTreeAdapterTypes.Document {
  if (hasOverlongControlRun(html) || hasOverlongNames(html)) throw new HtmlLimitError();
  let nodes = 0, nesting = 0;
  const formatting = new WeakMap<DefaultTreeAdapterTypes.Node, number>();
  // Counted in quarters of a node.
  const count = (quarters: number) => { if ((nodes += quarters) > maxNodes * 4) throw new HtmlLimitError(); };
  // A name of fewer than 13 characters is never a chain.
  const flat = (name: string) => name.length < 13 ? name : (" " + name).slice(1);
  const named = (attrs: { name: string; value: string }[]) => {
    for (const attr of attrs) attr.name = flat(attr.name);
    return attrs;
  };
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
  // parse5 hands text over a word or a gap at a time and appends each piece to its node's value, which V8 keeps as
  // a tree of every piece: five megabytes of single letters cost 150 MB. The pieces of the node being written are
  // held here and joined when the parser moves to another node.
  let written: DefaultTreeAdapterTypes.TextNode | undefined;
  const pieces: string[] = [];
  const join = () => { if (written && pieces.length) written.value += pieces.splice(0).join(""); };
  const write = (before: DefaultTreeAdapterTypes.ChildNode | undefined, piece: string): boolean => {
    if (!before || !defaultTreeAdapter.isTextNode(before)) return false;
    if (before !== written) {
      join();
      written = before;
    }
    if (pieces.push(piece) === 4096) join();
    return true;
  };
  const parser = new TableTextParser({ treeAdapter: { ...defaultTreeAdapter,
    createElement: (tag, namespace, attrs) => (count(4 + 2 * attrs.length), FORMATTING.has(tag) && copy(attrs),
      defaultTreeAdapter.createElement(flat(tag), namespace, named(attrs))),
    createCommentNode: data => (count(4), defaultTreeAdapter.createCommentNode(data)),
    setDocumentType: (document, ...parts) => defaultTreeAdapter.setDocumentType(document, flat(parts[0]), flat(parts[1]), flat(parts[2])),
    appendChild: (parent, child) => (nest(parent, child), defaultTreeAdapter.appendChild(parent, child)),
    insertBefore: (parent, child, ref) => (nest(parent, child), defaultTreeAdapter.insertBefore(parent, child, ref)),
    insertText: (parent, piece) => {
      if (!write(parent.childNodes[parent.childNodes.length - 1], piece)) (count(1), defaultTreeAdapter.insertText(parent, piece));
    },
    insertTextBefore: (parent, piece, ref) => {
      // Text moved out of a table goes in front of it, and the table is its parent's last child: looked for from the
      // start, each piece of that text would pass every sibling.
      const { childNodes } = parent;
      const at = childNodes[childNodes.length - 1] === ref ? childNodes.length - 1 : childNodes.indexOf(ref);
      if (!write(childNodes[at - 1], piece)) (count(1), defaultTreeAdapter.insertTextBefore(parent, piece, ref));
    },
    // Attributes a repeated <html> or <body> start tag adds to the element already open.
    adoptAttributes: (recipient, attrs) => {
      const held = recipient.attrs.length;
      defaultTreeAdapter.adoptAttributes(recipient, named(attrs));
      count(2 * (recipient.attrs.length - held));
    },
  } });
  // A piece held for a table is a text node not yet built.
  parser.held = () => count(1);
  parser.tokenizer.write(html, true);
  join();
  return parser.document;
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
