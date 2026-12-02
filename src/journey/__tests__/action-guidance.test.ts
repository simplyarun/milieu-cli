import { describe, expect, it } from "vitest";
import { apiNavigationInstructions, decisionSchema, parseDecision } from "../decision.js";

const templates = apiNavigationInstructions.split("\n").filter((line) => line.startsWith("{"));

describe("API actor instruction examples", () => {
  it("uses placeholders for every observation-specific value", () => {
    expect(templates.map((line) => JSON.parse(line))).toEqual([
      { action: "open_link", linkId: "LINK_ID", path: null, disposition: null, answer: null, evidenceIds: [] },
      { action: "get_api", linkId: null, path: "API_PATH", disposition: null, answer: null, evidenceIds: [] },
      { action: "finish", linkId: null, path: null, disposition: "answer", answer: "YOUR_ANSWER", evidenceIds: ["API_EVENT_ID"] },
    ]);
    expect(apiNavigationInstructions).not.toMatch(/\/|\ba\d+-[el]\d+\b|\bcontrol-e\d+\b/);
  });

  it("parses each filled template using the six required decision fields", () => {
    const values = {
      LINK_ID: "a3-l2",
      API_PATH: "/observatory/readings",
      YOUR_ANSWER: "There are two readings.",
      API_EVENT_ID: "a3-e5",
    };
    for (const line of templates) {
      const decision = JSON.parse(line, (_key, value: unknown) =>
        typeof value === "string" && Object.hasOwn(values, value) ? values[value as keyof typeof values] : value);
      expect(Object.keys(decision).sort()).toEqual([...decisionSchema.required].sort());
      expect(parseDecision(decision)).toEqual(decision);
      if (decision.action !== "finish") {
        expect(parseDecision({ ...decision, evidenceIds: [values.API_EVENT_ID] })).toBe("NAVIGATION_EVIDENCE_IDS");
      }
    }
  });
});
