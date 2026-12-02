import { describe, expect, it } from "vitest";
import { HtmlLimitError, parseHtml } from "../html.js";

describe("HTML inspection budgets", () => {
  it("counts the document elements and comments", () => {
    expect(() => parseHtml("<main><!--Note--></main>", 5)).not.toThrow();
    expect(() => parseHtml("<main><!--Note--></main>", 4)).toThrow(HtmlLimitError);
  });

  it("charges copied formatting attributes when a paragraph reopens an inline element", () => {
    const plain = "<p><b>first<p>second";
    const attributed = '<p><b title="Documentation">first<p>second';
    expect(() => parseHtml(plain, 50, 20)).not.toThrow();
    expect(() => parseHtml(attributed, 50, 20)).toThrow(HtmlLimitError);
    expect(() => parseHtml(attributed, 50, 100)).not.toThrow();
  });
});
