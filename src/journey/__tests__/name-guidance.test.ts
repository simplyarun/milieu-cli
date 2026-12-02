import { describe, expect, it } from "vitest";
import { parseCase, type JourneyCase } from "../case.js";
import { budgets, type Message } from "../contracts.js";
import { actorInstructions, apiNavigationInstructions } from "../decision.js";
import { validateRunReport } from "../report-validation.js";
import { runJourney } from "../runner.js";

const origin = "https://harbor.example.org";
const start = "/manual/index";
const guide = "/manual/beacons";
const startPage = '<a href="/manual/beacons">Harbor guide</a>';
const task = "Which beacon lights the east quay? Answer with the beacon name and cite the guide.";
const description = "At the harbor's entrance, the Lumen beacon lights the east quay.";
const base = {
  schemaVersion: 1, id: "quay-light", startPath: start,
  targets: { local: { docsOrigin: origin, fixtureId: "harbor-manual", releaseId: "winter" } },
  scope: { docsPathPrefixes: ["/manual/"] },
};

function grounded(prompt: string, excerpt: string, value: string) {
  return parseCase({ ...base, kind: "grounded_answer", prompt,
    expect: { disposition: "answer", sourcePath: guide, excerpt, value } });
}

// The scripted actor reads the linked page, optionally performs the documented GET, then cites its last observation.
// Capture each history as it was sent, since the runner updates the system message when the next page arrives.
async function observe(c: JourneyCase, page: string, answer: string, initial = startPage, status = 200) {
  const histories: Message[][] = [];
  const empty = { linkId: null, path: null, disposition: null, answer: null, evidenceIds: [] };
  const report = await runJourney(c, {
    mode: "scripted", target: "local", repeat: 1,
    backend: {
      identity: { provider: "scripted", requested: "reader", resolved: ["reader"], digest: null },
      async decide(messages) {
        histories.push(messages.map((message) => ({ ...message })));
        const observation = JSON.parse(messages.at(-1)!.content);
        if (observation.path === start) return { ...empty, action: "open_link", linkId: observation.links[0].linkId };
        if (c.kind === "api_read" && observation.kind === "page") return { ...empty, action: "get_api", path: "/harbor/levels" };
        return { ...empty, action: "finish", disposition: "answer", answer, evidenceIds: [observation.id] };
      },
    },
    transport: () => async (url) => {
      if (url.pathname === start) return { status: 200, mediaType: "text/html", body: Buffer.from(initial) };
      if (url.pathname === guide) return { status, mediaType: "text/html", body: Buffer.from(page) };
      if (url.pathname === "/harbor/levels") return { status: 200, mediaType: "application/json", body: Buffer.from('{"level":"high"}') };
      throw new Error("unexpected fixture request");
    },
  });
  return { attempt: validateRunReport(report).attempts[0], histories, systems: histories.map((h) => h[0].content) };
}

describe("name formatting in the actor's actual history", () => {
  it("uses a public type cue on the descriptive page and grades the actor's full answer", async () => {
    const { attempt, systems } = await observe(grounded(task, description, "Lumen"), description, "Lumen beacon");
    expect(systems[0]).toBe(actorInstructions);
    expect(systems[1]).toContain("the [NAME] beacon");
    expect(systems[1]).not.toContain("Lumen");
    expect(attempt.answer).toBe("Lumen beacon");
    expect(attempt.assertions).toContainEqual(expect.objectContaining({
      id: "docs.value", verdict: "fail", code: "VALUE_MISMATCH", expected: "Lumen", observed: "Lumen beacon",
    }));
  });

  it.each([
    "The Museum closes. Crew inspect the beacon every morning.",
    "The Museum closes! Crew inspect the beacon every morning.",
    "The Museum closes? Crew inspect the beacon every morning.",
    "The Museum closes... Crew inspect the beacon every morning.",
    "The Museum closes… Crew inspect the beacon every morning.",
  ])("keeps the ordinary instructions when the name frame crosses a sentence boundary: %s", async (text) => {
    const { systems } = await observe(grounded(task, text, "Lumen"), text, "Unknown");
    expect(systems).toEqual([actorInstructions, actorInstructions]);
  });

  it.each(["Lumen", "A. B. Frost", "J.P."])("recognizes a name within a middle sentence: %s", async (name) => {
    const text = `Ferries dock at noon. At dusk the ${name} beacon lights the quay. Boats depart at dawn.`;
    const { systems, attempt } = await observe(grounded(task, text, name), text, name);
    expect(systems[1]).toContain("the [NAME] beacon");
    expect(systems[1]).not.toContain(name);
    expect(attempt.answer).toBe(name);
    expect(attempt.verdict).toBe("pass");
  });

  it.each([
    ["A".repeat(71), true],
    ["A".repeat(72), false],
    ["J. " + "A".repeat(69), false],
  ] as const)("preserves the bounded name frame for %s", async (name, activates) => {
    const text = `At dusk the ${name} beacon lights the quay.`;
    const { systems } = await observe(grounded(task, text, name), text, name);
    expect(systems[1].includes("the [NAME] beacon")).toBe(activates);
  });

  it("retains the name cue when an unrelated code example uses quotes", async () => {
    const text = 'The Lumen beacon marks the quay. Set mode to "quiet".';
    const { systems } = await observe(grounded(task, text, "Lumen"), text, "Lumen");
    expect(systems[1]).toContain("the [NAME] beacon");
  });

  it("finds a later valid name after a rejected frame", async () => {
    const text = "The Museum closes. Crew inspect the J. P. Frost beacon at dawn.";
    const { systems, attempt } = await observe(grounded(task, text, "J. P. Frost"), text, "J. P. Frost");
    expect(systems[1]).toContain("the [NAME] beacon");
    expect(attempt.verdict).toBe("pass");
  });

  it.each([
    ["The Lumen beacon marks the west quay. The east quay uses “silver beacon”.", "silver beacon"],
    ["The Lumen beacon marks the west quay. The east quay uses ‘silver beacon’.", "silver beacon"],
    ["The Lumen beacon marks the west quay. The east quay uses 'silver beacon'.", "silver beacon"],
    ["The Lumen beacon marks the west quay. The east quay's official name is Violet Beacon.", "Violet Beacon"],
    ["The Lumen beacon marks the west quay. The register lists the east light under the name: copper beacon.", "copper beacon"],
  ])("preserves an entire quoted or declared name", async (text, name) => {
    const { attempt, systems } = await observe(grounded(task, text, name), text, name);
    expect(systems).toEqual([actorInstructions, actorInstructions]);
    expect(attempt.verdict).toBe("pass");
    expect(attempt.answer).toBe(name);
  });

  it("derives guidance only from text within the actor's observation budget", async () => {
    const excerpt = "the Sunstone beacon guides the travelers";
    const hiddenValue = "verifier-only-canary";
    const text = "Tide notes. ".repeat(budgets.observationBytes) + excerpt;
    const { histories, systems, attempt } = await observe(grounded(task, excerpt, hiddenValue), text, "unknown");
    expect(systems).toEqual([actorInstructions, actorInstructions]);
    expect(JSON.stringify(histories)).not.toContain(hiddenValue);
    expect(JSON.stringify(histories)).not.toContain(excerpt);
    expect(attempt.code).toBe("INCOMPLETE_BODY");
  });

  it.each([
    "What voltage does the beacon use? Return its voltage and cite the guide.",
    "Which beacon lights the east quay? Return its voltage and omit the manufacturer's name.",
    "Do not return the beacon name. Return its voltage and cite the guide.",
  ])("preserves the ordinary instructions for a non-name request", async (prompt) => {
    const text = description + " It uses 12 volts.";
    const { systems, attempt } = await observe(grounded(prompt, text, "12 volts"), text, "12 volts");
    expect(systems).toEqual([actorInstructions, actorInstructions]);
    expect(attempt.verdict).toBe("pass");
  });

  it.each([200, 404])("clears the previous page's cue on the next page at HTTP %i", async (status) => {
    const second = "The lamp's registered name is Blue Beacon.";
    const { systems } = await observe(grounded(task, second, "Blue Beacon"), second, "Blue Beacon", description + startPage, status);
    expect(systems[0]).toContain("the [NAME] beacon");
    expect(systems[1]).toBe(actorInstructions);
  });

  it("selects only the API templates for a documented API read, even when the task asks for a name", async () => {
    const c = parseCase({ ...base, kind: "api_read", prompt: task,
      targets: { local: { ...base.targets.local, apiOrigin: origin } },
      scope: { ...base.scope, apiPaths: ["/harbor/levels"] },
      expect: { apiPath: "/harbor/levels", requiredDocsPath: guide, requiredDocsExcerpt: "GET /harbor/levels",
        status: 200, assertions: [{ id: "level", op: "equals", pointer: "/level", value: "high" }] } });
    const { systems, attempt } = await observe(c, description + " Use GET /harbor/levels for the readings.", "high");
    expect(systems).toHaveLength(3);
    expect(new Set(systems)).toEqual(new Set([actorInstructions + "\n" + apiNavigationInstructions]));
    expect(attempt.verdict).toBe("pass");
  });
});
