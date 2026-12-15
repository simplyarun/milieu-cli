import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/check-privacy.ts", import.meta.url));
// Do not inherit a Git hook's index or work tree when staging the fixtures.
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function check(files: Record<string, string>, failure?: string) {
  const cwd = mkdtempSync(join(tmpdir(), "milieu-privacy-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd, env });
    copyFileSync(new URL("../../../.gitignore", import.meta.url), join(cwd, ".gitignore"));
    for (const [path, text] of Object.entries({ "package.json": '{"author":"example"}', ...files })) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    execFileSync("git", ["add", "--force", "."], { cwd, env, stdio: "pipe" });
    // Local files outside the index should not affect the result.
    writeFileSync(join(cwd, "AGENTS.md"), "private-example");
    const result = spawnSync(process.execPath, [script], { cwd, env, encoding: "utf8" });
    expect(result.stdout + result.stderr).not.toContain("private-example");
    expect(result.status, result.stderr).toBe(failure ? 1 : 0);
    if (failure) expect(result.stderr).toContain(failure);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe("repository privacy check", () => {
  it("allows handles, API routes and portable paths", () => {
    check({ "guide.md": "https://example.org/home/news /users/{id} ~/project $HOME/project" });
  });

  it.each([".planning", ".archify", "docs/superpowers"])("rejects a force-added file under %s", path => {
    check({ [path + "/private-example.md"]: "" }, "tracked path");
  });

  it.each(["/Users/", "/home/", "file:///Users/", "C:\\Users\\", "C:\\\\Users\\\\"])(
    "rejects a home path under %s", prefix => {
      check({ "guide.md": "See " + prefix + "private-example" }, "home directory");
    });

  it.each([{ author: "Example <private-example@example.org>" }, { maintainers: [{ email: "private-example@example.org" }] }])(
    "rejects contact email metadata", person => {
      check({ "package.json": JSON.stringify(person) }, "email addresses");
    });
});
