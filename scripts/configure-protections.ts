// Owner setup. Run with Node and an authenticated GitHub CLI. Only --apply writes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const apply = process.argv[2] === "--apply";
assert(process.argv.length === (apply ? 3 : 2), "Usage: node scripts/configure-protections.ts [--apply]");

function api(path: string, method = "GET", body?: object) {
  const args = ["api", "--hostname", "github.com", "repos/simplyarun/milieu-cli" + path, "--method", method];
  if (body) args.push("--input", "-");
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", input: JSON.stringify(body) }));
}

// Require the upstream tests too. GitHub treats skipped downstream jobs as passing.
const checks = [
  ...["22.19.0", "22.x", "24.x", "26.x"].map(node => `test (ubuntu-latest, ${node})`),
  "test (macos-latest, 24.x)", "test (windows-latest, 24.x)",
  ...["ubuntu", "macos", "windows"].map(os => `installed-cli (${os}-latest)`),
].map(context => ({ context, integration_id: 15368 }));
const ruleset = {
  name: "Milieu main", target: "branch", enforcement: "active", bypass_actors: [],
  conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
  rules: [
    { type: "deletion" }, { type: "non_fast_forward" },
    { type: "pull_request", parameters: {
      required_review_thread_resolution: true, required_approving_review_count: 0,
      require_code_owner_review: false, require_last_push_approval: false, dismiss_stale_reviews_on_push: true,
    } },
    { type: "required_status_checks", parameters: {
      strict_required_status_checks_policy: true, required_status_checks: checks,
    } },
  ],
};
const environment = "/environments/npm-publish";
const policies = environment + "/deployment-branch-policies";
const reviewer = { type: "User", id: 86504533 };
const publish = {
  reviewers: [reviewer], prevent_self_review: false,
  deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
};

interface Rule {
  type: string;
  parameters?: {
    required_review_thread_resolution?: boolean;
    strict_required_status_checks_policy?: boolean;
    required_status_checks?: typeof checks;
  };
}

// The release job can read effective rules, but only an administrator can verify bypass actors.
function mainProtected(rules: Rule[]): boolean {
  const required = rules.filter(rule => rule.type === "required_status_checks" &&
    rule.parameters?.strict_required_status_checks_policy).flatMap(rule => rule.parameters?.required_status_checks ?? []);
  return rules.some(rule => rule.type === "deletion") && rules.some(rule => rule.type === "non_fast_forward") &&
    rules.some(rule => rule.type === "pull_request" && rule.parameters?.required_review_thread_resolution) &&
    checks.every(check => required.some(r => r.context === check.context && r.integration_id === check.integration_id));
}

function inspectPublish() {
  const env = api(environment);
  if (env.deployment_branch_policy === null && env.protection_rules.length === 0) return "empty";
  assert.deepEqual(env.deployment_branch_policy, publish.deployment_branch_policy, "Expected custom deployment branches.");
  const review = env.protection_rules.find((r: Rule) => r.type === "required_reviewers");
  assert(review?.reviewers.length === 1 && review.reviewers[0].type === reviewer.type &&
    review.reviewers[0].reviewer.id === reviewer.id, "Expected the repository owner as npm-publish reviewer.");
  const branches = api(policies);
  if (branches.total_count === 0) return "missing-branch";
  const branch = branches.branch_policies[0];
  assert(branches.total_count === 1 && branch.type === "branch" && branch.name === "main",
    "Only the main branch may deploy to npm-publish.");
  return "ready";
}

if (apply) {
  const repo = api("");
  assert(repo.id === 1187550171 && repo.owner.id === reviewer.id && repo.default_branch === "main", "Unexpected repository.");
  const state = inspectPublish();
  const sets = api("/rulesets?per_page=100");
  const matches = sets.filter((s: { name: string }) => s.name === ruleset.name);
  assert(sets.length < 100 && matches.length <= 1, "Review existing rulesets manually.");
  const selected = matches[0] ?? api("/rulesets", "POST", ruleset);
  const current = api("/rulesets/" + selected.id);
  assert(current.target === "branch" && current.enforcement === "active" && mainProtected(current.rules),
    "Review the existing Milieu main ruleset manually.");
  assert.deepEqual(current.bypass_actors, [], "Expected no bypasses. Use an administrator login to verify.");
  assert.deepEqual(current.conditions, ruleset.conditions);

  // Never replace an existing approval or branch policy. Resume after a partial setup.
  if (state === "empty") api(environment, "PUT", publish);
  if (state !== "ready") api(policies, "POST", { name: "main", type: "branch" });
}

const main = mainProtected(api("/rules/branches/main?per_page=100"));
const npm = inspectPublish();
if (!main || npm !== "ready") {
  if (!main) console.error("Missing required pull request, CI, deletion or force-push rules on main.");
  if (npm !== "ready") console.error("Missing npm-publish approval or main-only deployment policy.");
  console.error("Review settings or run node scripts/configure-protections.ts --apply as a repository administrator.");
  process.exit(1);
}
console.log("Verified main and npm-publish protections on simplyarun/milieu-cli.");
