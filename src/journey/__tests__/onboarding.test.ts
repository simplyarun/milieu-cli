import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { parseCase, type GroundedCase } from "../case.js";
import { type ModelBackend } from "../contracts.js";
import { runJourney } from "../runner.js";

const root = new URL("../../../docs/examples/onboarding/", import.meta.url);
async function observe(stage: string, edit?: "missing" | "other-stage") {
  const fixture = parseCase(JSON.parse(await readFile(new URL(stage + ".json", root), "utf8"))) as GroundedCase;
  const page = await readFile(new URL("pages/" + stage + ".html", root), "utf8");
  const production = "/docs/production-activation.html";
  const backend: ModelBackend = {
    identity: { provider: "scripted", requested: "guide", resolved: ["guide"], digest: null },
    async decide(messages) {
      const observation = JSON.parse(messages.at(-1)!.content);
      if (observation.links.length) return { action: "open_link", linkId: observation.links[0].linkId,
        path: null, disposition: null, answer: null, evidenceIds: [] };
      return { action: "finish", linkId: null, path: null, disposition: "answer",
        answer: edit === "other-stage" ? "Identity review" : fixture.expect.value, evidenceIds: [observation.id] };
    },
  };
  const requests: string[] = [];
  const run = await runJourney(fixture, { mode: "scripted", target: "manual", repeat: 1, backend,
    transport: () => async url => {
      requests.push(url.pathname);
      let body = page;
      if (edit === "missing") body = page.replace(fixture.expect.excerpt, "");
      if (edit === "other-stage") body = url.pathname === production
        ? await readFile(new URL("pages/production-activation.html", root), "utf8")
        : page + '<a href="' + production + '">Production activation</a>';
      return { status: 200, mediaType: "text/html", body: Buffer.from(body) };
    } });
  return { run, requests };
}

describe("packaged Cairn Ledger onboarding cases", () => {
  it.each(["test-credential", "account-claim", "production-activation"])("answers only the documented %s question", async stage => {
    const { run, requests } = await observe(stage);
    expect(requests).toEqual(["/docs/" + stage + ".html"]);
    expect(run.counts.pass).toBe(1);
    expect(run.control).toBeNull();
  });
  it("identifies the missing sentence on a complete account-claim page", async () => {
    const { run } = await observe("account-claim", "missing");
    expect(run.attempts[0].assertions[0]).toMatchObject({ id: "docs.passage", verdict: "fail",
      code: "PASSAGE_MISMATCH", evidenceIds: ["a1-e1"] });
  });
  it("rejects a genuine production citation for an account-claim question", async () => {
    const { run, requests } = await observe("account-claim", "other-stage");
    expect(requests).toEqual(["/docs/account-claim.html", "/docs/production-activation.html"]);
    expect(run.attempts[0]).toMatchObject({ verdict: "fail", code: "MISSING_EVIDENCE" });
  });
});
