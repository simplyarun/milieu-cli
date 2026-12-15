import { describe, expect, it } from "vitest";
import { redactReportText } from "../report-privacy.js";
import { checkJsonLd } from "../../bridges/standards/json-ld.js";
import { gradeLlmsIndex } from "../../bridges/standards/llms-txt.js";

describe("URL privacy in report evidence", () => {
  it.each([
    ["https://user:p@ss@site.example/path?key=one&other=two#part", "https://site.example/path"],
    ["See https://u:raw password@site.example/path", "See https://site.example/path"],
    ["HTTPS:///user:pass@site.example/path", "HTTPS:///site.example/path"],
    ["See //user:pass@site.example:8080/page#part", "See //site.example:8080/page"],
    ["Contact: mailto:team@site.example?subject=one two", "Contact: mailto:team@site.example"],
    ["# private-fragment", ""],
    ["https://First Last:secret@site.example/contact", "https://site.example/contact"],
    ["Contact: https://First Last:secret@site.example/contact", "Contact: https://site.example/contact"],
    ["https://team.name member@site.example/page", "https://site.example/page"],
    ["https://team member@site.example/page", "https://site.example/page"],
    ["https://site.example/org//project@1.0/file", "https://site.example/org//project@1.0/file"],
    ["/org//project@1.0/file", "/org//project@1.0/file"],
    ["Contact: https://site.example:8080 or team@site.example", "Contact: https://site.example:8080 or team@site.example"],
    ["terms?session=one", "terms"],
    ["?session=one", ""],
    ["#fragment", ""],
    ["See https://site.example and team@site.example", "See https://site.example and team@site.example"],
    ["https://www.npmjs.com/package/@scope/name", "https://www.npmjs.com/package/@scope/name"],
  ])("filters %s", (input, expected) => {
    expect(redactReportText(input)).toBe(expected);
  });

  it("retains only a Markdown heading marker in the llms.txt preview", () => {
    expect(redactReportText("# Guide /v1/items?redirect=https://user:pass@site.example", "firstLine")).toBe("# Guide /v1/items");
  });

  it("removes credentials before limiting the length of site-provided strings", () => {
    const url = "https://private-user:" + "a".repeat(600) + "@site.example/docs";
    const ld = checkJsonLd(`<script type="application/ld+json">{"@context":"${url}","@type":"Product"}</script>`);
    const index = gradeLlmsIndex({ ok: true, url: "https://site.example/llms.txt",
      status: 200, redirects: [], headers: {}, durationMs: 1, body: "# See " + url });
    expect(ld.data?.blocks[0].context).toBe("https://site.example/docs");
    expect(index.check.data?.firstLine).toBe("# See https://site.example/docs");
  });
});
