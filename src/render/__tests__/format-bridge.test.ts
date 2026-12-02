import { describe, it, expect } from "vitest";
import type { BridgeResult } from "../../core/types.js";
import { formatBridge } from "../format-bridge.js";

function stripAnsi(str: string): string {
  return str.replace(
    /[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g,
    "",
  );
}

describe("formatBridge", () => {
  it("formats a scored bridge with high score", () => {
    const bridge: BridgeResult = {
      id: 1,
      name: "Reachability",
      status: "evaluated",
      score: 85,
      scoreLabel: "pass",
      checks: [],
      durationMs: 230,
    };
    const output = stripAnsi(formatBridge(bridge, false));
    expect(output).toContain("Reachability: Is my product surface accessible to AI agents?");
    expect(output).toContain("85");
    expect(output).toContain("(230ms)");
  });

  it("formats a scored bridge with partial score", () => {
    const bridge: BridgeResult = {
      id: 2,
      name: "Standards",
      status: "evaluated",
      score: 42,
      scoreLabel: "partial",
      checks: [],
      durationMs: 1450,
    };
    const output = stripAnsi(formatBridge(bridge, false));
    expect(output).toContain("Standards: Does my product surface publish machine-readable standards?");
    expect(output).toContain("42");
    expect(output).toContain("(1450ms)");
  });

  it("derives the measured count from the checks, excluding policy skips and ignoring a stored value", () => {
    const bridge: BridgeResult = {
      id: 1,
      name: "Reachability",
      status: "evaluated",
      score: 100,
      scoreLabel: "pass",
      checks: [
        { id: "https", label: "HTTPS available", status: "pass" },
        { id: "http_status", label: "HTTP status", status: "error" },
        { id: "crawler_policy_gptbot", label: "GPTBot", status: "error", data: { policy: "skip" } },
      ],
      durationMs: 20,
    };
    expect(stripAnsi(formatBridge(bridge))).toContain("100  (20ms) · 1 of 2 checks measured");
    expect(stripAnsi(formatBridge({ ...bridge, measurement: { measured: 2, eligible: 2 } }))).toBe(stripAnsi(formatBridge(bridge)));
    expect(stripAnsi(formatBridge({ ...bridge, checks: bridge.checks.slice(0, 1), measurement: { measured: 1, eligible: 1 } })))
      .not.toContain("checks measured");
  });

  it("shows the Separation evidence summary", () => {
    const bridge: BridgeResult = {
      id: 3,
      name: "Separation",
      status: "evaluated",
      score: null,
      scoreLabel: null,
      checks: [
        { id: "api_presence", label: "API presence", status: "pass" },
        { id: "developer_docs", label: "Developer docs", status: "pass" },
        { id: "sdk_references", label: "SDK references", status: "pass" },
        { id: "webhook_support", label: "Webhook support", status: "fail" },
      ],
      message: "API described in OpenAPI · Developer docs linked and fetched · SDK/package reference found",
      durationMs: 320,
    };
    const output = stripAnsi(formatBridge(bridge, false));
    expect(output).toContain("Separation: Does my product surface expose API infrastructure?");
    expect(output).toContain(bridge.message!);
    expect(output).not.toContain("signals detected");
    bridge.checks[0].status = "error";
    expect(formatBridge(bridge)).toContain("3 of 4 checks measured");
    expect(output).toContain("(320ms)");
  });

  it("formats a scored Bridge 4 (Schema)", () => {
    const bridge: BridgeResult = {
      id: 4,
      name: "Schema",
      status: "evaluated",
      score: 50,
      scoreLabel: "partial",
      checks: [],
      durationMs: 10,
    };
    const output = stripAnsi(formatBridge(bridge, false));
    expect(output).toContain("Schema: Can agents use the APIs correctly?");
    expect(output).toContain("50");
    expect(output).toContain("(10ms)");
  });

  it("formats a scored Bridge 5 (Context)", () => {
    const bridge: BridgeResult = {
      id: 5,
      name: "Context",
      status: "evaluated",
      score: 30,
      scoreLabel: "fail",
      checks: [],
      durationMs: 15,
    };
    const output = stripAnsi(formatBridge(bridge, false));
    expect(output).toContain("Context: Can agents trust and leverage the context?");
    expect(output).toContain("30");
    expect(output).toContain("(15ms)");
  });
});
