import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { executeJourney } from "../cli.js";
import * as demo from "../demo.js";

const invitation = "Star Milieu for your next API review at https://github.com/simplyarun/milieu-cli\n";

function terminal(redirected?: "stdin" | "stdout" | "stderr", env: NodeJS.ProcessEnv = {}) {
  const stdout = vi.fn();
  const stderr = vi.fn();
  vi.stubGlobal("process", Object.create(process, {
    stdin: { value: { isTTY: redirected !== "stdin" } },
    stdout: { value: { isTTY: redirected !== "stdout", write: stdout } },
    stderr: { value: { isTTY: redirected !== "stderr", write: stderr } },
    env: { value: env },
    exitCode: { value: undefined, writable: true },
  }));
  return { stdout, stderr };
}

describe("Journey demo invitation", () => {
  let fixture: Awaited<ReturnType<typeof demo.runDemo>>;
  beforeAll(async () => { fixture = await demo.runDemo(); });
  beforeEach(() => { vi.spyOn(demo, "runDemo").mockResolvedValue(fixture); });

  it("prints one invitation on stderr after a successful interactive text demo", async () => {
    const { stdout, stderr } = terminal();
    await executeJourney("demo", [], {});
    expect(stdout.mock.calls[0][0]).toContain("Scripted fixture");
    expect(stdout.mock.calls[0][0]).not.toContain("github.com/simplyarun/milieu-cli");
    expect(stderr.mock.calls).toEqual([[invitation]]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each(["stdin", "stdout", "stderr"] as const)("stays quiet if %s is redirected", async stream => {
    const { stderr } = terminal(stream);
    await executeJourney("demo", [], {});
    expect(stderr).not.toHaveBeenCalled();
  });

  it.each(["CI", "GITHUB_ACTIONS"])("stays quiet if %s is present, even with a terminal", async key => {
    const { stderr } = terminal(undefined, { [key]: "" });
    await executeJourney("demo", [], {});
    expect(stderr).not.toHaveBeenCalled();
  });

  it("preserves JSON output even with a terminal", async () => {
    const { stdout, stderr } = terminal();
    await executeJourney("demo", [], { json: true });
    expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ kind: "journey_demo", ok: true });
    expect(stderr).not.toHaveBeenCalled();
  });

  it("stays quiet when the demo fails its fixture checks", async () => {
    const { stderr } = terminal();
    vi.mocked(demo.runDemo).mockResolvedValueOnce({ ...fixture, ok: false });
    await executeJourney("demo", [], {});
    expect(process.exitCode).toBe(2);
    expect(stderr).not.toHaveBeenCalled();
  });
});
