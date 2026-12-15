import { describe, it, expect } from "vitest";
import { checkMetaRobots, checkXRobotsTag } from "../meta-robots.js";

describe("checkMetaRobots", () => {
  it("returns pass when no meta robots tag in head", () => {
    const html = "<html><head><title>Test</title></head><body></body></html>";
    const result = checkMetaRobots(html);
    expect(result.id).toBe("meta_robots");
    expect(result.label).toBe("Meta Robots Tags");
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("No restrictive meta robots tags found");
    expect(result.data).toEqual({ directives: [], directivesTotal: 0 });
  });

  it("returns fail when noindex is present", () => {
    const html = `<html><head><meta name="robots" content="noindex"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("noindex");
  });

  it("returns partial when nofollow is present", () => {
    const html = `<html><head><meta name="robots" content="nofollow"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("partial");
    expect(result.detail).toContain("nofollow");
  });

  it("returns fail when both noindex and nofollow (noindex takes priority)", () => {
    const html = `<html><head><meta name="robots" content="noindex, nofollow"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("noindex");
  });

  it("handles reversed attribute order (content before name)", () => {
    const html = `<html><head><meta content="noindex" name="robots"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("fail");
  });

  it("detects googlebot noindex", () => {
    const html = `<html><head><meta name="googlebot" content="noindex"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("partial");
    expect(result.data?.scopedDirectives).toEqual({ googlebot: ["noindex"] });
  });

  it("detects bingbot noindex", () => {
    const html = `<html><head><meta name="bingbot" content="noindex"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("partial");
    expect(result.data?.scopedDirectives).toEqual({ bingbot: ["noindex"] });
  });

  it("handles single quotes", () => {
    const html = `<html><head><meta name='robots' content='noindex'></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("fail");
  });

  it("returns pass for index, follow (no restrictive directives)", () => {
    const html = `<html><head><meta name="robots" content="index, follow"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("pass");
  });

  it("ignores meta tag only in body (not in head)", () => {
    const html = `<html><head><title>Test</title></head><body><meta name="robots" content="noindex"></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("pass");
  });

  it("returns pass when HTML has no head tag", () => {
    const html = `<html><body><p>Hello</p></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("pass");
  });

  it("handles self-closing meta tag", () => {
    const html = `<html><head><meta name="robots" content="noindex" /></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("fail");
  });

  it("is case insensitive", () => {
    const html = `<html><head><META NAME="ROBOTS" CONTENT="NOINDEX"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.status).toBe("fail");
  });

  it("stores found directives in data", () => {
    const html = `<html><head><meta name="robots" content="noindex, nofollow"></head><body></body></html>`;
    const result = checkMetaRobots(html);
    expect(result.data).toBeDefined();
    expect((result.data as { directives: string[] }).directives).toContain("noindex");
    expect((result.data as { directives: string[] }).directives).toContain("nofollow");
  });
});

describe("checkXRobotsTag", () => {
  it("returns pass when no x-robots-tag header", () => {
    const result = checkXRobotsTag({});
    expect(result.id).toBe("x_robots_tag");
    expect(result.label).toBe("X-Robots-Tag Header");
    expect(result.status).toBe("pass");
    expect(result.detail).toBe("No X-Robots-Tag header");
  });

  it("returns fail for noindex", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "noindex" });
    expect(result.status).toBe("fail");
  });

  it("returns partial for nofollow", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "nofollow" });
    expect(result.status).toBe("partial");
  });

  it("returns partial for noarchive", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "noarchive" });
    expect(result.status).toBe("partial");
  });

  it("returns fail for none", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "none" });
    expect(result.status).toBe("fail");
  });

  it("returns fail when noindex combined with nofollow (noindex wins)", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "noindex, nofollow" });
    expect(result.status).toBe("fail");
  });

  it("returns pass for 'all' directive", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "all" });
    expect(result.status).toBe("pass");
  });

  it("stores raw header value and directives in data", () => {
    const result = checkXRobotsTag({ "x-robots-tag": "noindex, nofollow" });
    expect(result.data).toBeDefined();
    const data = result.data as { directives: string[]; raw: string };
    expect(data.raw).toBe("noindex, nofollow");
    expect(data.directives).toContain("noindex");
    expect(data.directives).toContain("nofollow");
  });
});

it("reads unquoted meta attributes in an implicit head and ignores inert markup", () => {
  const inert = '<!-- <meta name=robots content=noindex> --><script>"<meta name=robots content=none>"</script>';
  expect(checkMetaRobots(inert + '<meta name=robots content=nofollow>').status).toBe("partial");
});

it("evaluates complete directives only in applicable header scopes", () => {
  expect(checkXRobotsTag({ "x-robots-tag": "otherbot: noindex, nofollow, googlebot: x-noindex" }).status).toBe("pass");
  expect(checkMetaRobots('<meta name=robots content=none>').status).toBe("fail");
});

it("preserves general and targeted directives in meta and HTTP evidence", () => {
  const meta = '<meta name=robots content=nosnippet><meta name=gptbot content=none><meta name=otherbot content=noindex>';
  const header = "nosnippet, gptbot: none, otherbot: noindex";
  for (const check of [checkMetaRobots(meta), checkXRobotsTag({ "x-robots-tag": header })]) {
    expect(check.status).toBe("partial");
    expect(check.data).toMatchObject({ directives: ["nosnippet"], scopedDirectives: { gptbot: ["noindex", "nofollow"] } });
    expect(check.detail).toContain("gptbot: noindex");
  }
  expect(checkXRobotsTag({ "x-robots-tag": "googlebot: nofollow, *: noindex" }).status).toBe("fail");
  expect(checkMetaRobots('<meta name=gptbot content=nofollow><meta name=robots content=noindex>').status).toBe("fail");
});

it("keeps the date comma inside unavailable_after", () => {
  const raw = "unavailable_after: Mon, 25 Jun 2029 12:30:00 GMT, googlebot: nosnippet";
  expect(checkXRobotsTag({ "x-robots-tag": raw }).data).toMatchObject({
    directives: ["unavailable_after: mon, 25 jun 2029 12:30:00 gmt"], scopedDirectives: { googlebot: ["nosnippet"] },
  });
});

it.each([
  ["https://private-user:private-a,private-b@example.com/docs", 2],
  ["https://private-user:private-a private-b@example.com/docs", 2],
  ["/docs?token=private-a,private-b private-c", 3],
  ["/docs#private-a,private-b", 2],
] as const)("keeps split URL parts out of robots samples for %s", (reference, pieces) => {
  const content = `nofollow ${reference}, noindex`;
  const meta = checkMetaRobots(`<meta name="robots" content="${content}">`);
  const header = checkXRobotsTag({ "x-robots-tag": content });
  for (const check of [meta, header]) {
    expect(check.status).toBe("fail");
    expect(check.data).toMatchObject({
      directives: ["nofollow", "noindex"], directivesTotal: pieces + 2, directivesTruncated: true,
    });
    expect(JSON.stringify(check)).not.toContain("private-");
  }
});

it("scores original scoped tokens and keeps clean meta tags independently", () => {
  const content = "noindex?token=private-a,private-b, noarchive";
  const meta = checkMetaRobots(`<meta name="gptbot" content="${content}"><meta name="robots" content="index, follow">`);
  const header = checkXRobotsTag({ "x-robots-tag": "gptbot: " + content });
  for (const check of [meta, header]) {
    expect(check.status).toBe("partial");
    expect(check.detail).toContain("gptbot: noarchive");
    expect(check.data).toMatchObject({
      scopedDirectives: { gptbot: ["noarchive"] }, scopedDirectivesTotal: { gptbot: 3 }, scopedDirectivesTruncated: true,
    });
    expect(JSON.stringify(check)).not.toContain("private-");
  }
  expect(meta.data?.directives).toEqual(["index", "follow"]);
  expect(meta.data).not.toHaveProperty("directivesTruncated");
  expect(header.data).toMatchObject({ raw: null, rawOmitted: true });
});

it.each(["noai", "noimageai", "nosnippet"])("recognizes the %s directive in both representations", value => {
  expect(checkMetaRobots('<meta name=robots content=' + value + '>').status).toBe("partial");
  expect(checkXRobotsTag({ "x-robots-tag": value }).status).toBe("partial");
});

it("keeps directives for unrecognized dotted agents out of the global policy", () => {
  expect(checkXRobotsTag({ "x-robots-tag": "custom.bot: noindex" }).status).toBe("pass");
});

it("grades every meta robots token but stores a bounded sample", () => {
  const tokens = Array.from({ length: 100_000 }, (_, i) => "t" + i).join(" ");
  const long = "x".repeat(300);
  const check = checkMetaRobots(`<meta name=robots content="index ${long} ${tokens} noindex"><meta name=gptbot content="${tokens} nofollow">`);
  expect(check.status).toBe("fail");
  expect(check.detail).toBe("Restrictive meta robots directives found: noindex, gptbot: nofollow");
  expect(check.data).toMatchObject({
    directives: ["index", ...Array.from({ length: 31 }, (_, i) => "t" + i)], directivesTotal: 100_003,
    scopedDirectives: { gptbot: Array.from({ length: 32 }, (_, i) => "t" + i) }, scopedDirectivesTotal: { gptbot: 100_001 },
    directivesTruncated: true, scopedDirectivesTruncated: true,
  });
  expect(JSON.stringify(check).length).toBeLessThan(16 * 1024);
});

it("counts stored directives without a truncation flag when nothing was cut", () => {
  const check = checkMetaRobots('<meta name=robots content="index, follow"><meta name=googlebot content=nosnippet>');
  expect(check.data).toEqual({ directives: ["index", "follow"], directivesTotal: 2,
    scopedDirectives: { googlebot: ["nosnippet"] }, scopedDirectivesTotal: { googlebot: 1 } });
  expect(checkXRobotsTag({ "x-robots-tag": "noarchive" }).data).toEqual({ directives: ["noarchive"], directivesTotal: 1, raw: "noarchive" });
});

it("stores a 256-character token and flags a 257-character one it leaves out", () => {
  const kept = "a".repeat(256), dropped = "b".repeat(257);
  const check = checkMetaRobots(`<meta name=robots content="${kept} ${dropped}">`);
  expect(check.data).toEqual({ directives: [kept], directivesTotal: 2, directivesTruncated: true });
});

it("bounds and flags each scoped directive list on its own", () => {
  const kept = "a".repeat(256), dropped = "b".repeat(257);
  const check = checkMetaRobots(`<meta name=bingbot content="nosnippet"><meta name=googlebot content="${kept} ${dropped}">`);
  expect(check.data).toEqual({ directives: [], directivesTotal: 0,
    scopedDirectives: { googlebot: [kept], bingbot: ["nosnippet"] }, scopedDirectivesTotal: { googlebot: 2, bingbot: 1 },
    scopedDirectivesTruncated: true });
});

it.each([32, 33])("stores at most 32 of %i tokens in each scope", count => {
  const tokens = Array.from({ length: count }, (_, i) => "t" + i);
  const check = checkMetaRobots(`<meta name=robots content="${tokens.join(" ")}"><meta name=gptbot content="${tokens.join(", ")}">`);
  expect(check.data).toEqual({ directives: tokens.slice(0, 32), directivesTotal: count,
    scopedDirectives: { gptbot: tokens.slice(0, 32) }, scopedDirectivesTotal: { gptbot: count },
    ...(count > 32 && { directivesTruncated: true, scopedDirectivesTruncated: true }) });
});
