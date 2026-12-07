import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/verify-candidate-run.ts", import.meta.url));
const run = { id: 123, repository: { id: 42 }, head_repository: { id: 42 }, head_sha: "a".repeat(40),
  head_branch: "main", path: ".github/workflows/ci.yml", event: "push", status: "completed", conclusion: "success" };
const api = "https://api.github.example";

function verify(changes: Partial<typeof run>, env: Record<string, string> = {}, status = 200) {
  const preload = `globalThis.fetch = async (url, options) => {
    if (url !== "${api}/repos/owner/project/actions/runs/123" || options.redirect !== "error") throw new Error("Unexpected GitHub request");
    return Response.json(${JSON.stringify({ ...run, ...changes })}, { status: ${status} });
  };`;
  return spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload), script], {
    encoding: "utf8", env: { ...process.env, GITHUB_API_URL: api, GITHUB_REF: "refs/heads/main", DEFAULT_BRANCH: "main",
      GITHUB_SHA: run.head_sha, GITHUB_REPOSITORY: "owner/project", GITHUB_REPOSITORY_ID: "42", GH_TOKEN: "fixture", CI_RUN_ID: "123", ...env },
  });
}

describe("CI run provenance before package download", () => {
  it.each([run.path, run.path + "@main"])("accepts a completed successful push from %s", path => {
    const result = verify({ path });
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    { head_sha: "b".repeat(40) }, { head_branch: "other" }, { event: "pull_request" }, { id: 124 },
    { repository: { id: 99 } }, { head_repository: { id: 99 } }, { path: ".github/workflows/other.yml" },
    { status: "in_progress" }, { conclusion: "failure" },
  ])("refuses a run with different provenance or outcome (%j)", changes => {
    const result = verify(changes);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected a successful CI push run");
  });

  it("refuses a release dispatched on a different branch", () => {
    const result = verify({}, { GITHUB_REF: "refs/heads/other" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Select the default branch");
  });

  it("requires a numeric run ID before looking up the run", () => {
    const result = verify({}, { CI_RUN_ID: "run/123" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Expected a numeric CI run ID");
  });

  it("refuses an unsuccessful run lookup", () => {
    const result = verify({}, {}, 404);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("GitHub could not verify CI run");
  });
});
