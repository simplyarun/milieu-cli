import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { caseFingerprint, parseCase, stringDigest, type ApiCase } from "../case.js";
import { budgets, type RunReport, type ModelBackend, type ProductResponse } from "../contracts.js";
import { runJourney } from "../runner.js";
import { compareRuns } from "../compare.js";
import { caseTemplate, fixtureBackend, fixtureTransport, runDemo, runFixture } from "../demo.js";
import { validateRunReport } from "../report-validation.js";

describe("documented API discovery", () => {
  it("separates a guessed route from a broken payload on matched controls", async () => {
    const { runs } = await runDemo();
    const catalogs = runs.filter((r) => r.caseKind === "api_read");
    expect(catalogs.map((r) => r.target.name)).toEqual(["working", "broken", "docs-missing"]);
    const [working, broken, missing] = catalogs.map(validateRunReport);
    expect(new Set(catalogs.map((r) => r.caseFingerprint)).size).toBe(1);
    expect(new Set(catalogs.map((r) => r.target.fixtureId)).size).toBe(1);
    for (const r of catalogs) expect(r.schemaVersion).toBe(2);
    const expected = [
      [working, "pass", undefined, "pass", 0],
      [missing, "fail", "api.docs_excerpt", "pass", 0],
      [broken, "fail", "items-array", "fail", 1],
    ] as const;
    for (const [r, actor, decisive, control, gate] of expected) {
      expect(r.attempts[0].verdict).toBe(actor);
      expect(r.attempts[0].assertions.find((a) => a.verdict !== "pass")?.id).toBe(decisive);
      expect(r.control?.verdict).toBe(control);
      expect(compareRuns(working, r, true).exitCode).toBe(gate);
      expect(r.control?.assertions.some((a) => a.id.startsWith("api.docs"))).toBe(false);
      expect(r.attempts[0].assertions.find((a) => a.id === "api.status")?.observed).toBe(200);
    }
    expect(missing.attempts[0].assertions.find((a) => a.id === "items-array")?.verdict).toBe("pass");
  });
});

describe("excerpt parsing and v1 compatibility", () => {
  const archived = JSON.parse(
    readFileSync(new URL("./fixtures/catalog-rc4-v1.json", import.meta.url), "utf8"),
  );
  it("preserves the archived fingerprint for an omitted requirement and reads v1 pairs", async () => {
    const c = caseTemplate("api_read") as ApiCase;
    const v2 = caseFingerprint(c);
    delete c.expect.requiredDocsExcerpt;
    expect(caseFingerprint(parseCase(c))).toBe(archived.caseFingerprint);
    expect(v2).not.toBe(archived.caseFingerprint);
    expect(compareRuns(archived, archived, true).exitCode).toBe(0);
    const oldCase = await runJourney(c, {
      mode: "scripted",
      target: "baseline",
      repeat: 1,
      backend: fixtureBackend(),
      transport: () => fixtureTransport("api_read", "docs-missing"),
    });
    expect(validateRunReport(oldCase)).toMatchObject({ schemaVersion: 1, counts: { pass: 1 } });
    const current = await runFixture("api_read", "working");
    expect(compareRuns(oldCase, current, true)).toMatchObject({
      exitCode: 2,
      report: { compatible: false, mismatches: expect.arrayContaining(["run schema version"]) },
    });
  });
  it.each([
    null,
    "",
    "   ",
    "\u200b",
    "GET /v1/items-old",
    "GET /v1/items.json",
    "GET /v1/items/10",
    "GET /prefix/v1/items",
    "GET /v1/items?q=1",
    "GET /v1/items#x",
    "GET /v1/items%20other",
  ])("requires the complete path in visible text %#", (excerpt) => {
    const c = caseTemplate("api_read");
    expect(() => parseCase({ ...c, expect: { ...c.expect, requiredDocsExcerpt: excerpt } })).toThrow();
  });
  it("requires a scoped documentation path", () => {
    const c = caseTemplate("api_read") as ApiCase;
    delete c.expect.requiredDocsPath;
    expect(() => parseCase(c)).toThrow("requiredDocsPath");
  });
  it("points demo readers to the individual run", async () => {
    expect(() => validateRunReport({ kind: "journey_demo", runs: [] })).toThrow(
      "Extract one report from the demo runs array.",
    );
  });
});
const guide = "/docs/quickstart";
const route = "/v1/items";
const standard = "GET /v1/items";
const page = (s: string) => ({ status: 200, mediaType: "text/html", body: Buffer.from(s) });
const blank = { linkId: null, path: null, disposition: null, answer: null, evidenceIds: [] };
const visit = { ...blank, action: "open_link", linkId: "a1-l1" };
const get = { ...blank, action: "get_api", path: route };
const finishRead = (id: string) => ({ ...blank, action: "finish", disposition: "answer", evidenceIds: [id] });
async function catalog(
  pages: ProductResponse[],
  decisions: unknown[] = [visit, get, finishRead("a1-e3")],
  expected = standard,
  credential?: string,
) {
  const c = caseTemplate("api_read") as ApiCase;
  c.expect.requiredDocsExcerpt = expected;
  let turn = 0,
    reads = 0;
  const model: ModelBackend = { ...fixtureBackend(), credentialForRedaction: () => credential, decide: async () => decisions[turn++] };
  return validateRunReport(
    await runJourney(c, {
      mode: "scripted",
      target: "baseline",
      repeat: 1,
      backend: model,
      transport: () => async (url, signal) =>
        url.pathname === guide ? pages[reads++] : fixtureTransport("api_read", "working")(url, signal),
    }),
  );
}
const assertion = (r: RunReport) => r.attempts[0].assertions.find((a) => a.id === "api.docs_excerpt")!;

describe("actor-visible instruction evidence", () => {
  it.each([
    "FORGET /v1/items",
    "GET /v1/items;param=1",
    "GET /v1/items,extra",
    "GET /v1/items-old",
    "GET /v1/items.json",
    "GET /v1/items/1",
    "GET /v1/items?x=1",
    "<script>GET /v1/items</script>",
    "<style>GET /v1/items</style>",
    "<template>GET /v1/items</template>",
    "<div hidden='false'><p>GET /v1/items</p></div>",
  ])("rejects hidden and partial-route matches %#", async (text) => {
    const r = await catalog([page(text)]);
    expect(assertion(r)).toMatchObject({
      verdict: "fail",
      code: "DOCS_EXCERPT_MISSING",
      coverage: "complete",
      evidenceIds: ["a1-e2", "a1-e3"],
    });
    expect(r.control?.verdict).toBe("pass");
  });
  it("requires a word boundary at the end of the required instruction", async () => {
    const report = await catalog([page("GET /v1/items returns products")], undefined, "GET /v1/items returns product");
    expect(assertion(report)).toMatchObject({ verdict: "fail", code: "DOCS_EXCERPT_MISSING" });
  });
  it("accepts Chinese and Japanese instructions embedded in running text", async () => {
    for (const [excerpt, continuation] of [["GET /v1/items 读取", "商品"], ["GET /v1/items 商品", "を取得"]]) {
      const report = await catalog([page(excerpt + continuation)], undefined, excerpt);
      expect(assertion(report)).toMatchObject({ verdict: "pass", observed: excerpt });
    }
  });
  it("rejects excerpts too large for any observation", () => {
    const c = caseTemplate("api_read") as ApiCase;
    c.expect.requiredDocsExcerpt = standard + " " + "é".repeat(budgets.observationBytes / 2);
    expect(() => parseCase(c)).toThrow("observation budget");
  });
  it("stores a normalized matched span, digest and both evidence IDs", async () => {
    const long = "Café " + "x".repeat(320) + " " + standard;
    const r = await catalog(
      [page("<p>" + long.replace("Café ", "Cafe\u0301    ") + "</p>")],
      undefined,
      long,
    );
    expect(r.requirements).toMatchObject({ requiredDocsExcerptDigest: stringDigest(long) });
    const a = assertion(r);
    expect(a).toMatchObject({
      coverage: "complete",
      verdict: "pass",
      observed: { sha256: stringDigest(long) },
      evidenceIds: ["a1-e2", "a1-e3"],
    });
    expect(a.observed).toEqual(a.expected);
    expect(JSON.stringify(r)).not.toContain("x".repeat(257));
  });
  it("accepts a visible bounded match on a clipped page but rejects a route continuation after the cutoff", async () => {
    const prefix = "x".repeat(budgets.observationBytes - standard.length - 1) + " ";
    const good = await catalog([page(prefix + standard + " then continue")]);
    expect(assertion(good)).toMatchObject({ verdict: "pass", observed: standard, coverage: "clipped" });
    const clipped = await catalog([page(prefix + standard + "-old and continue")]);
    expect(assertion(clipped)).toMatchObject({
      verdict: "inconclusive",
      code: "INCOMPLETE_BODY",
      coverage: "clipped",
    });
    const beyond = await catalog([page("x".repeat(budgets.observationBytes) + " " + standard)]);
    expect(assertion(beyond).verdict).toBe("inconclusive");
  });
  it("reports only safe evidence if sanitization creates or removes the instruction", async () => {
    const created = await catalog([page("GET\u202e/v1/items")]);
    expect(assertion(created)).toMatchObject({
      coverage: "redacted",
      verdict: "inconclusive",
      code: "REDACTED_EVIDENCE",
    });
    const removed = await catalog([page("private-canary " + standard)], undefined, standard, "private-canary " + standard);
    expect(assertion(removed)).toMatchObject({
      coverage: "redacted",
      observed: { missing: true },
      verdict: "inconclusive",
    });
    expect(JSON.stringify(removed)).not.toContain("private-canary");
    const unrelated = await catalog([page("private-canary. " + standard)], undefined, standard, "private-canary");
    expect(assertion(unrelated).verdict).toBe("pass");
  });
  it("accepts a valid second read only when it precedes the assessed API request", async () => {
    const pages = [page("No instruction."), page(standard)];
    const before = await catalog(pages, [visit, visit, get, finishRead("a1-e4")]);
    expect(assertion(before)).toMatchObject({ verdict: "pass", evidenceIds: ["a1-e3", "a1-e4"] });
    const after = await catalog(pages, [visit, get, visit, finishRead("a1-e3")]);
    expect(assertion(after)).toMatchObject({ verdict: "fail", evidenceIds: ["a1-e2", "a1-e3"] });
    const late = await catalog([page(standard)], [get, visit, finishRead("a1-e2")]);
    expect(late.attempts[0].code).toBe("DOCS_ORDER");
    expect(assertion(late)).toMatchObject({ coverage: "not-read", evidenceIds: ["a1-e2"] });
  });
  it("preserves uncertainty from an unsuccessful eligible read alongside a complete miss", async () => {
    const unavailable: ProductResponse = { ...page(""), status: null, code: "TARGET_TIMEOUT" };
    const r = await catalog([page("No instruction."), unavailable], [visit, visit, get, finishRead("a1-e4")]);
    expect(assertion(r)).toMatchObject({
      coverage: "unavailable",
      code: "TARGET_TIMEOUT",
      verdict: "inconclusive",
      evidenceIds: ["a1-e3", "a1-e4"],
    });
    expect(r.attempts[0].assertions.find((a) => a.id === "items-array")?.verdict).toBe("pass");
  });
});

describe("loaded v2 evidence", () => {
  const mutations: Array<[string, (r: RunReport) => void]> = [
    [
      "foreign page",
      (r) => {
        assertion(r).evidenceIds[0] = "a2-e2";
      },
    ],
    [
      "control API",
      (r) => {
        assertion(r).evidenceIds[1] = "control-e1";
      },
    ],
    [
      "visible span",
      (r) => {
        assertion(r).observed = "different";
      },
    ],
    [
      "requirement digest",
      (r) => {
        Object.assign(r.requirements, { requiredDocsExcerptDigest: "0".repeat(64) });
      },
    ],
    [
      "coverage",
      (r) => {
        assertion(r).coverage = "clipped";
      },
    ],
    [
      "page after API",
      (r) => {
        const a = assertion(r);
        a.evidenceIds.reverse();
      },
    ],
    [
      "wrong required page",
      (r) => {
        assertion(r).evidenceIds[0] = "a1-e1";
      },
    ],
    [
      "missing assertion",
      (r) => {
        r.attempts[0].assertions = r.attempts[0].assertions.filter((a) => a.id !== "api.docs_excerpt");
      },
    ],
    [
      "missing eligible payload check",
      (r) => {
        r.attempts[0].assertions = r.attempts[0].assertions.filter((a) => a.id !== "items-array");
      },
    ],
    [
      "v1 downgrade",
      (r) => {
        r.schemaVersion = 1;
      },
    ],
  ];
  it("rejects borrowing a real page ID from another finished attempt", async () => {
    const c = caseTemplate("api_read");
    const r = await runJourney(c, {
      mode: "scripted",
      target: "baseline",
      repeat: 2,
      backend: fixtureBackend(),
      transport: () => fixtureTransport("api_read", "working"),
    });
    expect(validateRunReport(r).counts.pass).toBe(2);
    const foreign = r.attempts[1].assertions.find((a) => a.id === "api.docs_excerpt")!.evidenceIds[0];
    assertion(r).evidenceIds[0] = foreign;
    expect(() => validateRunReport(r)).toThrow();
  });
  it.each(mutations)("rejects %s", async (_label, mutate) => {
    const r = await runFixture("api_read", "working");
    mutate(r);
    expect(() => validateRunReport(r)).toThrow();
  });
});

describe("conclusive actor checks in loaded v2 reports", () => {
  it.each([
    ["items-array", "POINTER_MISMATCH"],
    ["api.status", "STATUS_MISMATCH"],
    ["api.json", "JSON_INVALID"],
    ["api.disposition", "DISPOSITION_MISMATCH"],
  ])("rejects a claimed %s failure with a matching observation and consistent counts", async (id, code) => {
    const r = await runFixture("api_read", "working");
    const actor = r.attempts[0];
    const check = actor.assertions.find((a) => a.id === id)!;
    Object.assign(check, { verdict: "fail", code });
    expect(check.expected).toEqual(check.observed);
    if (id === "api.json" || id === "api.status") {
      actor.assertions = actor.assertions.filter(
        (a) => !["items-array", "first-sku"].includes(a.id) && (id !== "api.status" || a.id !== "api.json"),
      );
    }
    Object.assign(actor, { verdict: "fail", code });
    Object.assign(r.counts, { pass: 0, fail: 1 });
    expect(() => validateRunReport(r)).toThrow();
  });
});

it("requires a missing observation for a failed v2 citation check", async () => {
  const r = await catalog([page(standard)], [finishRead("made-up")]);
  const s = r.attempts[0].assertions[0];
  expect(s.id).toBe("evidence.references");
  s.observed = s.expected;
  expect(() => validateRunReport(r)).toThrow();
});

it("requires a skipped visit to agree with the observed page coverage", async () => {
  const r = await catalog([page(standard)], [get, visit, finishRead("a1-e2")]);
  const s = r.attempts[0].assertions[0];
  expect(s.id).toBe("api.docs");
  s.observed = s.expected;
  expect(() => validateRunReport(r)).toThrow();
});
