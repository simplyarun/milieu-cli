import { afterEach, describe, expect, it, vi } from "vitest";
import { green } from "../colors.js";
import { formatBridge } from "../format-bridge.js";
import { progressBar } from "../progress-bar.js";
import { statusSymbol } from "../symbols.js";

function terminal(platform: NodeJS.Platform, tty: boolean, env: NodeJS.ProcessEnv, columns = 100) {
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: platform }, env: { value: env },
    stdout: { value: { isTTY: tty, columns, hasColors: (count: number) => count === 16 } },
  }));
}

describe("terminal capabilities", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("uses color only on a capable interactive terminal by default", () => {
    terminal("linux", true, { TERM: "xterm" });
    expect(green("ready")).toContain("\x1b[");
    terminal("linux", true, { TERM: "dumb" });
    expect(green("ready")).toBe("ready");
    expect(statusSymbol("partial")).toBe("!");
    terminal("linux", false, { TERM: "dumb" });
    expect(statusSymbol("partial")).toBe("⚠");
    expect(green("ready")).toBe("ready");
  });

  it("uses ASCII on legacy Windows consoles and Unicode in Windows Terminal", () => {
    terminal("win32", true, { NO_COLOR: "1" });
    expect(statusSymbol("pass")).toBe("+");
    expect(progressBar(50)).toBe("######------");
    terminal("win32", true, { WT_SESSION: "test", NO_COLOR: "1" });
    expect(statusSymbol("pass")).toBe("✔");
    expect(progressBar(50)).toBe("██████░░░░░░");
  });

  it("wraps a scored bridge only when its label and bar do not fit the TTY", () => {
    const bridge = { id: 4, name: "Schema", status: "evaluated", score: 50, scoreLabel: "partial", checks: [], durationMs: 1 } as const;
    const render = () => formatBridge({ ...bridge, checks: [] });
    terminal("darwin", true, { NO_COLOR: "1" }, 40);
    expect(render()).toContain("\n    ██████");
    terminal("darwin", true, { NO_COLOR: "1" }, 120);
    expect(render()).not.toContain("\n");
    terminal("darwin", false, { NO_COLOR: "1" }, 40);
    expect(render()).not.toContain("\n");
  });
});
