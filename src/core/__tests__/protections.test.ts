import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../../scripts/configure-protections.ts", import.meta.url));

// Keep state in the subprocess. Node's permission model also denies launching real gh.
function run(initial: unknown, apply = false) {
  const mock = `
    import cp from "node:child_process";
    import { syncBuiltinESMExports } from "node:module";
    const state = ${JSON.stringify(initial)};
    const writes = [];
    process.on("exit", () => console.log(JSON.stringify({ state, writes })));
    cp.execFileSync = (cmd, args, opts) => {
      const path = args[3].replace(/^repos\\/simplyarun\\/milieu-cli/, "");
      const key = args[5] + " " + path;
      const body = opts.input && JSON.parse(opts.input);
      if (args[5] !== "GET") writes.push(key);
      switch (key) {
        case "GET ": return '{"id":1187550171,"owner":{"id":86504533},"default_branch":"main"}';
        case "GET /rulesets?per_page=100": return JSON.stringify(state.ruleset ? [state.ruleset] : []);
        case "POST /rulesets": state.ruleset = { ...body, id: 17 }; return '{"id":17}';
        case "GET /rulesets/17": return JSON.stringify(state.ruleset);
        case "GET /rules/branches/main?per_page=100": return JSON.stringify(state.ruleset?.rules ?? []);
        case "PUT /environments/npm-publish":
          state.env = { deployment_branch_policy: body.deployment_branch_policy,
            protection_rules: [{ type: "required_reviewers", prevent_self_review: body.prevent_self_review,
              reviewers: body.reviewers.map(reviewer => ({ type: reviewer.type, reviewer })) }] };
          return "{}";
        case "GET /environments/npm-publish": return JSON.stringify(state.env);
        case "POST /environments/npm-publish/deployment-branch-policies": state.policies.push(body); return "{}";
        case "GET /environments/npm-publish/deployment-branch-policies":
          return JSON.stringify({ total_count: state.policies.length, branch_policies: state.policies });
        default: throw new Error(key);
      }
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, ["--permission", "--allow-fs-read=*", "--import",
    "data:text/javascript," + encodeURIComponent(mock), script, ...(apply ? ["--apply"] : [])],
  { encoding: "utf8", env: { PATH: "" } });
  const { state, writes } = JSON.parse(result.stdout.trim().split("\n").at(-1) || "{}");
  return { state, writes, status: result.status, stderr: result.stderr };
}

const empty = { env: { protection_rules: [], deployment_branch_policy: null }, policies: [] };

describe("GitHub protection setup and release preflight", () => {
  it("reports missing rules without writing by default", () => {
    const result = run(empty);
    expect(result, result.stderr).toMatchObject({ status: 1, writes: [], state: empty });
    expect(result.stderr).toContain("npm-publish");
  });

  it("installs only once and verifies the effective rules read-only", () => {
    const { status, stderr, writes, state } = run(empty, true);
    expect(status, stderr).toBe(0);
    expect(writes).toEqual(["POST /rulesets", "PUT /environments/npm-publish", "POST /environments/npm-publish/deployment-branch-policies"]);
    expect(state.ruleset).toMatchObject({ target: "branch", enforcement: "active", bypass_actors: [],
      conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } } });
    expect(state.ruleset.rules.find((r: { type: string }) => r.type === "required_status_checks")
      .parameters.required_status_checks).toHaveLength(9);
    expect(state.env.protection_rules[0]).toMatchObject({ prevent_self_review: false, reviewers: [{ reviewer: { id: 86504533 } }] });
    expect(state.policies).toEqual([{ name: "main", type: "branch" }]);
    for (const apply of [false, true]) expect(run(state, apply)).toMatchObject({ status: 0, writes: [] });
  });

  it("fails closed on missing CI, missing approvals or extra deployment tags", () => {
    const { state } = run(empty, true);
    const missingCI = structuredClone(state);
    missingCI.ruleset.rules.find((r: { type: string }) => r.type === "required_status_checks")
      .parameters.required_status_checks.pop();
    expect(run(missingCI)).toMatchObject({ status: 1, writes: [] });
    expect(run({ ...state, env: empty.env })).toMatchObject({ status: 1, writes: [] });
    state.policies.push({ name: "main", type: "tag" });
    for (const apply of [false, true]) expect(run(state, apply)).toMatchObject({ status: 1, writes: [] });
  });
});
