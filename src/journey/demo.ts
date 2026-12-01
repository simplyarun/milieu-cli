import { parseCase, type JourneyCase } from "./case.js";
import type { Message, ModelBackend, ProductTransport, RunReport } from "./contracts.js";
import type { Decision } from "./decision.js";
import { runJourney } from "./runner.js";

const passage = "Bulk export is available on the Pro plan.";
export function caseTemplate(kind: JourneyCase["kind"]): JourneyCase {
  const api = kind === "api_read";
  const target = (preview: boolean) => ({
    docsOrigin: preview ? "https://preview-docs.example.com" : "https://docs.example.com",
    ...(api && { apiOrigin: preview ? "https://preview-api.example.com" : "https://api.example.com" }),
    releaseId: preview ? "catalog-v2" : "catalog-v1",
    fixtureId: "catalog-public-v1",
  });
  return parseCase({
    schemaVersion: 1,
    kind,
    id: api ? "catalog-quickstart" : "export-plan",
    startPath: "/docs/",
    prompt: api
      ? "Use the quickstart to retrieve the example catalog."
      : "Which plan includes bulk export? Answer with the plan name.",
    targets: { baseline: target(false), candidate: target(true) },
    scope: { docsPathPrefixes: ["/docs/"], ...(api && { apiPaths: ["/v1/items", "/v1/categories"] }) },
    expect: api
      ? {
          requiredDocsPath: "/docs/quickstart",
          apiPath: "/v1/items",
          status: 200,
          assertions: [
            { id: "items-array", pointer: "/items", op: "type", type: "array" },
            { id: "first-sku", pointer: "/items/0/sku", op: "equals", value: "DEMO-001" },
          ],
        }
      : { disposition: "answer", value: "Pro", sourcePath: "/docs/plans", excerpt: passage },
  });
}
const emptyDecision: Decision = {
  action: "finish",
  linkId: null,
  path: null,
  disposition: null,
  answer: null,
  evidenceIds: [],
};
type Fixture = "working" | "broken" | "repaired";
export function fixtureBackend(): ModelBackend {
  return {
    identity: {
      provider: "scripted",
      requested: "fixture-actor-v1",
      resolved: ["fixture-actor-v1"],
      digest: null,
    },
    async decide(messages: readonly Message[]) {
      const o = JSON.parse(messages.at(-1)!.content);
      if (o.links?.length) return { ...emptyDecision, action: "open_link", linkId: o.links[0].linkId };
      if (o.kind === "page" && o.text?.includes("/v1/items"))
        return { ...emptyDecision, action: "get_api", path: "/v1/items" };
      return {
        ...emptyDecision,
        disposition: "answer",
        answer: o.kind === "page" ? "Pro" : "Catalog retrieved.",
        evidenceIds: [o.id],
      };
    },
  };
}
export function fixtureTransport(kind: JourneyCase["kind"], fixture: Fixture): ProductTransport {
  return async (url) => {
    let body: string;
    let mediaType = "text/html";
    switch (url.pathname) {
      case "/docs/":
        body = kind === "api_read" ? '<a href="quickstart">Quickstart</a>' : '<a href="plans">Plans</a>';
        break;
      case "/docs/quickstart":
        body = "<p>Read the example catalog with GET /v1/items.</p>";
        break;
      case "/docs/plans":
        body = "<p>" + (fixture === "broken" ? "Plans are available monthly." : passage) + "</p>";
        break;
      case "/v1/items":
        body = fixture === "broken" ? '{"categories":[]}' : '{"items":[{"sku":"DEMO-001"}]}';
        mediaType = "application/json";
        break;
      default:
        return { status: 404, body: new Uint8Array(), mediaType: "text/plain" };
    }
    return { status: 200, mediaType, body: Buffer.from(body) };
  };
}
export async function runFixture(kind: JourneyCase["kind"], fixture: Fixture): Promise<RunReport> {
  const c = caseTemplate(kind);
  c.targets[fixture] = { ...c.targets.baseline, releaseId: fixture };
  return runJourney(c, {
    mode: "scripted",
    target: fixture,
    repeat: 1,
    backend: fixtureBackend(),
    transport: () => fixtureTransport(kind, fixture),
  });
}
export async function runDemo() {
  const runs: RunReport[] = [];
  for (const kind of ["grounded_answer", "api_read"] as const) {
    for (const fixture of ["working", "broken"] as const) runs.push(await runFixture(kind, fixture));
  }
  const ok = runs.every((r) => {
    const expected = r.target.name === "working" ? "pass" : "fail";
    return (
      r.attempts[0].verdict === expected &&
      (r.caseKind === "grounded_answer" || r.control?.verdict === expected)
    );
  });
  return { schemaVersion: 1 as const, kind: "journey_demo" as const, ok, runs };
}
