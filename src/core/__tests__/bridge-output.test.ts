import { describe, it, expect } from "vitest";
import { fitsBridgeOutput } from "../bridge-output.js";

describe("bridge output budgets", () => {
  it("charges repeated text before allocating a snapshot", () => {
    const text = "ordinary description ".repeat(8);
    expect(fitsBridgeOutput({ text }, 512, true)).toBe(true);
    expect(fitsBridgeOutput([text, text], 512, true)).toBe(false);
  });

  it("accounts for shared objects once in snapshots and every time in a JSON report", () => {
    const detail = { summary: "Project catalog entry" };
    expect(fitsBridgeOutput([detail, detail], 180, true)).toBe(true);
    expect(fitsBridgeOutput([detail, detail], 180, false)).toBe(false);
  });

  it("rejects cycles and excessively nested data in report output", () => {
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(fitsBridgeOutput(cyclic, 4096, false)).toBe(false);
    expect(fitsBridgeOutput(cyclic, 4096, true)).toBe(true);
    let deep: unknown = {};
    for (let i = 0; i < 260; i++) deep = [deep];
    expect(fitsBridgeOutput(deep, 48 * 1024 * 1024, true)).toBe(false);
  });
});
