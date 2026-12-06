import { spawnSync } from "node:child_process";
import { realpathSync, rmSync, symlinkSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// --- Hoisted mocks (available in vi.mock factories) ---
const { mockScan, mockFormatScanOutput } = vi.hoisted(() => ({
  mockScan: vi.fn(),
  mockFormatScanOutput: vi.fn(() => "formatted output"),
}));

vi.mock("../../core/scan.js", () => ({
  scan: mockScan,
}));

import { getVersion } from "../../core/version.js";

vi.mock("../../render/format-scan.js", () => ({
  formatScanOutput: mockFormatScanOutput,
}));

// --- Mock ScanResult for controlled test data ---
const mockScanResult = {
  ok: true,
  version: "0.1.0",
  url: "https://example.com",
  scannedOrigin: "https://example.com",
  incomplete: false,
  timestamp: "2026-01-01T00:00:00.000Z",
  durationMs: 1500,
  overallScore: 74,
  overallScoreLabel: "partial" as const,
  bridges: [
    {
      id: 1,
      name: "Reachability",
      status: "evaluated",
      score: 85,
      scoreLabel: "pass",
      checks: [
        { id: "https_available", label: "HTTPS Available", status: "pass" as const },
        { id: "robots_txt", label: "robots.txt", status: "fail" as const, detail: "No robots.txt found at example.com", why: "This host provides no guidance on crawling." },
      ],
      durationMs: 200,
    },
    {
      id: 2,
      name: "Standards",
      status: "evaluated",
      score: 63,
      scoreLabel: "partial",
      checks: [],
      durationMs: 800,
    },
    {
      id: 3,
      name: "Separation",
      status: "evaluated",
      score: null,
      scoreLabel: null,
      checks: [],
      durationMs: 300,
    },
    {
      id: 4,
      name: "Schema",
      status: "not_evaluated",
      score: null,
      scoreLabel: null,
      checks: [],
      durationMs: 0,
    },
    {
      id: 5,
      name: "Context",
      status: "not_evaluated",
      score: null,
      scoreLabel: null,
      checks: [],
      durationMs: 0,
    },
  ],
};

// --- Import after mocks ---
import { buildProgram } from "../index.js";

describe("CLI", () => {
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let savedExitCode: typeof process.exitCode;

  beforeEach(() => {
    vi.clearAllMocks();
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    savedExitCode = process.exitCode;
    process.exitCode = undefined as unknown as number;
    mockScan.mockImplementation(() => Promise.resolve(structuredClone(mockScanResult)));
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    process.exitCode = savedExitCode;
  });

  function createProgram() {
    return buildProgram().exitOverride();
  }

  // Test 1 (CLI-01): scan command parses URL argument and calls scan() with it
  it("scan command parses URL argument and calls scan()", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com"]);

    expect(mockScan).toHaveBeenCalledWith(
      "https://example.com",
      expect.objectContaining({ timeout: 10_000 }),
    );
  });

  // Test 2 (CLI-05): --version outputs the version string
  it("--version outputs the version string", async () => {
    const program = createProgram();
    try {
      await program.parseAsync(["node", "milieu", "--version"]);
    } catch {
      // CommanderError expected for --version with exitOverride
    }

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(output.trim()).toBe(getVersion());
  });

  // Test 3 (CLI-06): invalid URL writes error to stderr and sets exitCode 1
  it("exits nonzero and preserves the reachability report on abort", async () => {
    const report = structuredClone(mockScanResult);
    Object.assign(report.bridges[0], { abort: true, abortReason: "dns" });
    mockScan.mockResolvedValueOnce(report);
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(stdoutSpy.mock.calls[0][0])).bridges[0].abortReason).toBe("dns");
  });

  it("invalid URL writes error to stderr and sets exitCode 1", async () => {
    mockScan.mockResolvedValueOnce({
      ok: false,
      error: { kind: "invalid_url", message: "Invalid URL: not-a-url" },
    });

    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "not-a-url"]);

    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(stderrOutput).toContain("Invalid URL");
    expect(process.exitCode).toBe(1);
  });

  // Test 4 (JSON-01): --json outputs JSON.stringify(result) to stdout
  it("--json outputs JSON to stdout", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--json"]);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    const parsed = JSON.parse(output.trim());
    expect(parsed.overallScore).toBe(74);
    expect(parsed.version).toBe("0.1.0");
    // Compact JSON -- no indentation
    expect(output).not.toContain("  ");
  });

  // Test 5 (JSON-02): --json --pretty outputs formatted JSON
  it("--json --pretty outputs formatted JSON", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "milieu",
      "scan",
      "https://example.com",
      "--json",
      "--pretty",
    ]);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    // Pretty JSON has newlines and indentation
    expect(output).toContain("  ");
    expect(output).toContain("\n");
    const parsed = JSON.parse(output.trim());
    expect(parsed.overallScore).toBe(74);
  });

  // Test 6 (CLI-02): --timeout 5000 passes timeout: 5000 to scan()
  it("--timeout passes custom timeout to scan()", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "milieu",
      "scan",
      "https://example.com",
      "--timeout",
      "5000",
    ]);

    expect(mockScan).toHaveBeenCalledWith(
      "https://example.com",
      expect.objectContaining({ timeout: 5000 }),
    );
  });

  // Test 7 (CLI-03): --threshold 80 sets exitCode 1 when overallScore < 80
  it.each([
    ["--threshold", "typo"], ["--threshold", ""], ["--threshold", "101"],
    ["--timeout", "0"], ["--timeout", "Infinity"], ["--timeout", "1e3"], ["--deadline", "1e3"],
  ])("rejects invalid %s %j with a machine-readable error", async (flag, value) => {
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--json", flag, value]);
    expect(mockScan).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(stdoutSpy.mock.calls[0][0])).error.message).toContain(flag);
  });

  it("escapes control characters on stdout and preserves their value in decoded JSON", async () => {
    const message = "first\u009bsecond\r\n";
    mockScan.mockResolvedValueOnce({ ok: false, error: { kind: "scan_failed", message } });
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--json"]);
    const output = String(stdoutSpy.mock.calls[0][0]);
    expect(output).not.toContain("\u009b");
    expect(JSON.parse(output).error.message).toBe(message);
  });

  it("--threshold sets exitCode 1 when score is below threshold", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "milieu",
      "scan",
      "https://example.com",
      "--threshold",
      "80",
    ]);

    // overallScore is 74, threshold is 80 => exitCode 1
    expect(process.exitCode).toBe(1);
  });

  // Test 8 (CLI-03b): --threshold 70 does NOT set exitCode when overallScore >= 70
  it("--threshold does not set exitCode when score meets threshold", async () => {
    const program = createProgram();
    await program.parseAsync([
      "node",
      "milieu",
      "scan",
      "https://example.com",
      "--threshold",
      "70",
    ]);

    // overallScore is 74, threshold is 70 => no exitCode
    expect(process.exitCode).toBeUndefined();
  });

  // Test 9 (CLI-04): --quiet suppresses formatScanOutput, passes silent: true
  it("--quiet suppresses terminal output and passes silent to scan", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--quiet"]);

    expect(mockScan).toHaveBeenCalledWith(
      "https://example.com",
      expect.objectContaining({ silent: true }),
    );
    expect(mockFormatScanOutput).not.toHaveBeenCalled();
  });

  // Test 10 (CLI-04 + JSON-01): --json passes silent: true to scan
  it("--json passes silent: true to scan", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--json"]);

    expect(mockScan).toHaveBeenCalledWith(
      "https://example.com",
      expect.objectContaining({ silent: true }),
    );
  });

  // Test 11 (CLI-06): --json with invalid URL outputs JSON error object to stdout
  it("--json with invalid URL outputs JSON error to stdout", async () => {
    mockScan.mockResolvedValueOnce({
      ok: false,
      error: { kind: "invalid_url", message: "Invalid URL: bad-url" },
    });

    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "bad-url", "--json"]);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    const parsed = JSON.parse(output.trim());
    expect(parsed.ok).toBe(false);
    expect(parsed.error.kind).toBe("invalid_url");
    expect(parsed.error.message).toContain("Invalid URL");
    expect(parsed.version).toBe(getVersion());
    expect(process.exitCode).toBe(1);
    // Error should go to stdout (not stderr) in JSON mode
    const stderrOutput = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(stderrOutput).toBe("");
  });

  // Test 12: --json output includes why field on checks
  it("--json output includes why field on checks", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--json"]);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    const parsed = JSON.parse(output.trim());
    const robotsCheck = parsed.bridges[0].checks.find(
      (c: { id: string }) => c.id === "robots_txt",
    );
    expect(robotsCheck).toBeDefined();
    expect(typeof robotsCheck.why).toBe("string");
    expect(robotsCheck.why.length).toBeGreaterThan(0);
  });

  // Test 13: --json why field is status-aware
  it("--json why field is status-aware", async () => {
    const program = createProgram();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--json"]);

    const output = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    const parsed = JSON.parse(output.trim());
    const robotsCheck = parsed.bridges[0].checks.find(
      (c: { id: string }) => c.id === "robots_txt",
    );
    // robots_txt has status "fail", so why should contain the fail-specific text
    expect(robotsCheck.why).toContain("no guidance");
  });

  it("passes --deadline and --no-registry-lookup to scan()", async () => {
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--quiet", "--deadline", "30000", "--no-registry-lookup"]);
    expect(mockScan).toHaveBeenCalledWith("example.com", expect.objectContaining({ deadlineMs: 30_000, registryLookup: false }));
  });

  it("enables the registry lookup by default", async () => {
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--quiet"]);
    expect(mockScan).toHaveBeenCalledWith("example.com", expect.objectContaining({ registryLookup: true }));
  });

  it("--no-color strips terminal styling from the report", async () => {
    mockFormatScanOutput.mockReturnValueOnce("\u001b[31mformatted\u001b[39m output");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--no-color"]);
    expect(log).toHaveBeenCalledWith("formatted output");
    log.mockRestore();
  });

  it.each([
    [["--pretty"], "--pretty requires --json"],
    [["--explain-all"], "--explain-all requires --verbose"],
  ])("rejects %j as a usage error before scanning", async (flags, message) => {
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", ...flags]);
    expect(mockScan).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("")).toBe(`Error: ${message}\n`);
  });

  it("--require-complete rejects a skipped bridge even when the score meets the threshold", async () => {
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", "--threshold", "70", "--require-complete", "--json"]);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(String(stdoutSpy.mock.calls[0][0])).overallScore).toBe(74);
  });

  it.each([[[]], [["--json"]], [["--quiet"]]])("exits nonzero when Reachability was not evaluated %j", async flags => {
    const report = structuredClone(mockScanResult);
    Object.assign(report.bridges[0], { status: "not_evaluated", score: null, scoreLabel: null,
      checks: [], message: "Host V8 settings\u009bexceed the analysis heap limit" });
    report.overallScore = 0;
    mockScan.mockResolvedValueOnce(report);
    await createProgram().parseAsync(["node", "milieu", "scan", "example.com", ...flags]);
    expect(process.exitCode).toBe(1);
    const stderr = stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
    expect(stderr).toBe(flags.length ? "" : "Reachability not evaluated: Host V8 settings exceed the analysis heap limit\n");
    if (flags[0] === "--json") expect(JSON.parse(String(stdoutSpy.mock.calls[0][0])).bridges[0].status).toBe("not_evaluated");
  });

  const clear = "\x1b[1G\x1b[2K";
  const stageOutput = clear + "Scanning..." + clear + "Reachability" + clear;
  it.each([
    { name: "terminal", tty: true, columns: 80, expected: stageOutput },
    { name: "plain terminal", tty: true, columns: 80, flag: "--no-color", expected: stageOutput },
    { name: "narrow terminal", tty: true, columns: 5, expected: clear + "Scan" + clear + "Reac" + clear },
    { name: "zero width", tty: true, columns: 0, expected: "" },
    { name: "unknown width", tty: true, columns: undefined, expected: "" },
    { name: "redirected stderr", tty: false, columns: 80, expected: "" },
    { name: "quiet", tty: true, columns: 80, flag: "--quiet", expected: "" },
    { name: "JSON", tty: true, columns: 80, flag: "--json", expected: "" },
    { name: "CI terminal", tty: true, columns: 80, ci: "true", expected: "- Scanning...\n" },
    { name: "dumb terminal", tty: true, columns: 80, term: "dumb", expected: "- Scanning...\n" },
    { name: "scan error", tty: true, columns: 80, fail: true, expected: stageOutput + "Error: Invalid URL\n" },
  ])("writes and clears scan progress for $name", async ({ tty, columns, flag, ci, term, fail, expected }) => {
    const saved = (["isTTY", "columns"] as const).map(key => [key, Object.getOwnPropertyDescriptor(process.stderr, key)] as const);
    Object.defineProperties(process.stderr, { isTTY: { value: tty, configurable: true }, columns: { value: columns, configurable: true } });
    vi.stubEnv("CI", ci);
    vi.stubEnv("TERM", term ?? "xterm");
    mockScan.mockImplementationOnce(async (_url, options) => {
      options.onProgress?.("Reachability");
      return fail ? { ok: false, error: { kind: "invalid_url", message: "Invalid URL" } } : structuredClone(mockScanResult);
    });
    try {
      await createProgram().parseAsync(["node", "milieu", "scan", "example.com", ...(flag ? [flag] : [])]);
      expect(stderrSpy.mock.calls.map((call: unknown[]) => String(call[0])).join("")).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(process.stderr, key, descriptor);
        else delete (process.stderr as { isTTY?: boolean; columns?: number })[key];
      }
    }
  });
});

describe("scan request-limit flags", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScan.mockImplementation(() => Promise.resolve(structuredClone(mockScanResult)));
  });

  it("passes --max-concurrency and --max-requests through to scan()", async () => {
    const program = buildProgram().exitOverride();
    await program.parseAsync([
      "node", "milieu", "scan", "https://example.com",
      "--quiet", "--max-concurrency", "4", "--max-requests", "80",
    ]);

    expect(mockScan).toHaveBeenCalledWith(
      "https://example.com",
      expect.objectContaining({ maxConcurrency: 4, maxRequests: 80 }),
    );
  });

  it("leaves the limits undefined when the flags are not given", async () => {
    const program = buildProgram().exitOverride();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--quiet"]);

    const options = mockScan.mock.calls[0][1] as Record<string, unknown>;
    expect(options.maxConcurrency).toBeUndefined();
    expect(options.maxRequests).toBeUndefined();
  });
});

describe("scan request-limit flag validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
    process.exitCode = undefined as unknown as number;
    mockScan.mockImplementation(() => Promise.resolve(structuredClone(mockScanResult)));
  });

  afterEach(() => { vi.restoreAllMocks(); process.exitCode = undefined; });

  it("rejects non-numeric --max-requests before scanning", async () => {
    const program = buildProgram().exitOverride();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--quiet", "--max-requests", "abc"]);
    expect(process.exitCode).toBe(1);
    expect(mockScan).not.toHaveBeenCalled();
  });

  it("rejects zero --max-concurrency before scanning", async () => {
    const program = buildProgram().exitOverride();
    await program.parseAsync(["node", "milieu", "scan", "https://example.com", "--quiet", "--max-concurrency", "0"]);
    expect(process.exitCode).toBe(1);
    expect(mockScan).not.toHaveBeenCalled();
  });
});

describe("built CLI usage errors", () => {
  const cli = resolve(process.env.MILIEU_TEST_INSTALLED_CLI ?? "dist/cli/index.js");
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", timeout: 15_000 });

  it.each([
    [["scan", "--json"], "missing required argument 'url'"],
    [["scna", "--json"], "unknown command 'scna'"],
    [["--bogus", "--json"], "unknown option '--bogus'"],
  ])("writes one usage_error document for %j", (args, message) => {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("");
    const { error } = JSON.parse(result.stdout);
    expect(error).toMatchObject({ kind: "usage_error", message: expect.stringMatching(new RegExp(`^${message}`)) });
    expect(error.message).not.toContain("\n");
  });

  it("prefixes a terminal usage error once", () => {
    const result = run("scan");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("Error: missing required argument 'url'\n");
  });

  it.each([["--help"], ["--version"], ["help", "scan"]])("exits 0 for %j", (...args) => {
    const result = run(...args);
    expect(result.status).toBe(0);
    expect(result.stdout).not.toBe("");
    expect(result.stderr).toBe("");
  });

  // Derive from the real file so an installed .bin shim still yields index.js siblings.
  it.each([["extensionless", (file: string) => file.replace(/\.js$/, "")], ["directory", dirname]])("runs from the %s entry path", (_, derive) => {
    const file = realpathSync(cli);
    expect(file).toMatch(/\.js$/);
    const entry = derive(file);
    const version = spawnSync(process.execPath, [entry, "--version"], { encoding: "utf8", timeout: 15_000 });
    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe(getVersion());
    const unknown = spawnSync(process.execPath, [entry, "scna", "--json"], { encoding: "utf8", timeout: 15_000 });
    expect(unknown.status).toBe(1);
    expect(JSON.parse(unknown.stdout).error.kind).toBe("usage_error");
  });

  it("runs from a sibling symlink under --preserve-symlinks-main", () => {
    const file = realpathSync(cli);
    const link = resolve(dirname(file), `preserved-link-${process.pid}.js`);
    symlinkSync(file, link, "file");
    try {
      const version = spawnSync(process.execPath, ["--preserve-symlinks-main", link, "--version"], { encoding: "utf8", timeout: 15_000 });
      expect(version.status).toBe(0);
      expect(version.stdout.trim()).toBe(getVersion());
    } finally {
      rmSync(link, { force: true });
    }
  });

  it("writes usage to stderr for a bare invocation", () => {
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/^Usage: milieu/);
    expect(result.stderr).not.toContain("Error:");
    expect(result.stdout).toBe("");
  });
});
