import { Tokenizer, type DefaultTreeAdapterTypes, type Token } from "parse5";
import { describe, expect, it } from "vitest";
import { HtmlLimitError, MAX_NAME_CHARS, hasOverlongNames, parseHtml } from "../html.js";

const children = (node?: DefaultTreeAdapterTypes.Node) => node && "childNodes" in node ? node.childNodes : [];
/** The children of the body element, which follows the head in the html element. */
const bodyNodes = (document: DefaultTreeAdapterTypes.Document) => children(children(document.childNodes.at(-1))[1]);

describe("HTML inspection budgets", () => {
  it("bounds consecutive replaced characters and allows ordinary CRLF line endings", () => {
    const controls = "\r\0".repeat(MAX_NAME_CHARS / 2);
    expect(() => parseHtml("<!--" + controls + "\r-->")).toThrow(HtmlLimitError);
    expect(() => parseHtml("<!--" + controls + "\r\n-->")).not.toThrow();
  });
  it("counts the document elements and comments", () => {
    expect(() => parseHtml("<main><!--Note--></main>", 5)).not.toThrow();
    expect(() => parseHtml("<main><!--Note--></main>", 4)).toThrow(HtmlLimitError);
  });

  it("counts an attribute as half a node and a text node as a quarter", () => {
    // html, head and body, then four links of an element, an attribute and a text node each.
    const links = '<a href="/a">a</a><a href="/b">b</a><a href="/c">c</a><a href="/d">d</a>';
    expect(() => parseHtml(links, 10)).not.toThrow();
    expect(() => parseHtml(links, 9)).toThrow(HtmlLimitError);
  });

  it("counts the attributes a repeated html start tag adds to the element", () => {
    const repeated = "<html a><html b><html c><html d>";
    expect(() => parseHtml(repeated, 5)).not.toThrow();
    expect(() => parseHtml(repeated, 4)).toThrow(HtmlLimitError);
  });

  it("builds one text node from text that arrives a word at a time", () => {
    // parse5 appends each word and each gap to the node; kept that way, five megabytes of single letters hold 150 MB.
    const words = "a ".repeat(10_000);
    const [paragraph] = bodyNodes(parseHtml(`<p>${words}</p>`, 5));
    expect(children(paragraph)).toMatchObject([{ nodeName: "#text", value: words }]);
    // Text inside a table is moved out in front of it, a piece at a time.
    expect(bodyNodes(parseHtml(`<p>x</p><table>${words}</table>`))).toMatchObject([
      { nodeName: "p" }, { nodeName: "#text", value: words }, { nodeName: "table", childNodes: [] }]);
  });

  it("counts each word and gap a table holds back as a text node", () => {
    // parse5 keeps the text placed directly in a table until the next tag, and the tree sees none of it meanwhile.
    // html, head, body and table, then seven pieces: the first becomes the text node and six are held with it.
    const stray = "<table>a b c d";
    expect(() => parseHtml(stray, 6)).not.toThrow();
    expect(() => parseHtml(stray, 5)).toThrow(HtmlLimitError);
    // The gap between two rows is one piece, and is counted once, as the text node it becomes.
    const rows = "<table><tr><td>a</td></tr>\n<tr><td>b</td></tr>\n</table>";
    expect(() => parseHtml(rows, 10)).not.toThrow();
    expect(() => parseHtml(rows, 9)).toThrow(HtmlLimitError);
    expect(() => parseHtml("<table>" + "a ".repeat(400_000))).toThrow(HtmlLimitError);
    expect(bodyNodes(parseHtml("<table>" + "a ".repeat(300_000)))).toMatchObject([{ nodeName: "#text", value: "a ".repeat(300_000) }, { nodeName: "table" }]);
  });

  it("keeps long names as written", () => {
    const document = parseHtml('<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" ' +
      '"http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd"><x-custom-element-name Data-Attribute-Name-Long="v">');
    expect(document.childNodes[0]).toMatchObject({ name: "html", publicId: "-//W3C//DTD XHTML 1.0 Transitional//EN",
      systemId: "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd" });
    expect(bodyNodes(document)[0]).toMatchObject({ tagName: "x-custom-element-name",
      attrs: [{ name: "data-attribute-name-long", value: "v" }] });
  });

  it("charges copied formatting attributes when a paragraph reopens an inline element", () => {
    const plain = "<p><b>first<p>second";
    const attributed = '<p><b title="Documentation">first<p>second';
    expect(() => parseHtml(plain, 50, 20)).not.toThrow();
    expect(() => parseHtml(attributed, 50, 20)).toThrow(HtmlLimitError);
    expect(() => parseHtml(attributed, 50, 100)).not.toThrow();
  });
});

describe("names in one tag or doctype", () => {
  const long = "a".repeat(MAX_NAME_CHARS);

  it("refuses a tag or doctype whose names pass the limit, wherever the characters are", () => {
    const refused = [
      `<p ${long}>`, `<${long}a>`, `</p ${long}>`, `<!DOCTYPE ${long}>`, `<!doctype html PUBLIC "${long}">`,
      // Spread over many attributes, behind a quoted ">", and after text that is not a tag.
      "<p " + "attribute-name ".repeat(Math.ceil(MAX_NAME_CHARS / 14)) + ">", `<p title="a > b" ${long}>`, `a < b <i ${long}>`,
      `<script>if (a<b) x = "</script><p ${long}>`,
    ];
    for (const html of refused) expect([html.slice(0, 40), hasOverlongNames(html)]).toEqual([html.slice(0, 40), true]);
    expect(() => parseHtml(refused[0])).toThrow(HtmlLimitError);
  });

  it("reads a page whose long runs are values, text or comments", () => {
    const read = [
      `<p ${long.slice(2)}>`, `<img src="${long}${long}">`, `<img src='${long}${long}'>`, `<a href=${long}${long}>`,
      `<p>${long}${long}</p>`, `<!--${long}${long}-->`, `<script>var a = "${long}${long}";</script>`,
      "<p " + 'attribute-name="v" '.repeat(1000) + ">".repeat(2) + `<i ${long.slice(2)}>`,
    ];
    for (const html of read) expect([html.slice(0, 40), hasOverlongNames(html)]).toEqual([html.slice(0, 40), false]);
    expect(() => parseHtml(read[0])).not.toThrow();
  });

  it("counts the characters parse5 builds one at a time, for every tag at once", () => {
    const cases: [string, number][] = [
      ["<a b=c d>", 3], ['<a b="x>y" cc>', 4], ["<a b='\"' c>", 3], ["</a bcd>", 4], ["<a/b>", 2], ["<a =b>", 3], ["<a b = c>", 2],
      ["<a b=c/d e>", 3], ['<a b="c"d>', 3], ["<a=b c>", 4], ['<a "b>', 3], ["<abc <def>", 7], ["<a\tB\nc\fd\re>", 5],
      // What could start a tag is followed as one: here the value's "<cdef'" outweighs the tag's own two characters.
      ["<a b='<cdef'>", 5],
    ];
    for (const [html, names] of cases) {
      expect([html, hasOverlongNames(html, names - 1), hasOverlongNames(html, names)]).toEqual([html, true, false]);
    }
  });

  it("never counts fewer than parse5 builds", () => {
    const pieces = ["<", "</", ">", "=", '"', "'", "/", " ", "\n", "\0", "&amp;", "a", "B", "data-attribute-name", "<a ", "<p", "</p ", "<!doctype",
      "<!DOCTYPE html PUBLIC \"", "<!--", "-->", "<![CDATA[", "]]>", "<script>", "</script>", "<title>", "<svg>", " id=x", ' class="a b"'];
    let seed = 1;
    const random = (below: number) => (seed = (seed * 48_271) % 2_147_483_647) % below;
    for (let round = 0; round < 3000; round++) {
      let html = "";
      for (let piece = random(24); piece >= 0; piece--) html += pieces[random(pieces.length)];
      let built = 0;
      const tag = (token: Token.TagToken) => { built = Math.max(built, token.tagName.length + token.attrs.reduce((sum, attr) => sum + attr.name.length, 0)); };
      const ignore = () => {};
      new Tokenizer({ sourceCodeLocationInfo: false }, { onStartTag: tag, onEndTag: tag, onComment: ignore, onEof: ignore, onCharacter: ignore,
        onNullCharacter: ignore, onWhitespaceCharacter: ignore,
        onDoctype: token => { built = Math.max(built, (token.name ?? "").length + (token.publicId ?? "").length + (token.systemId ?? "").length); },
      }).write(html, true);
      if (built) expect([html, hasOverlongNames(html, built - 1)]).toEqual([html, true]);
    }
  });
});
