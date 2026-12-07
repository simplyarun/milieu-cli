// Verify the CI run before the publish job downloads its package.
import assert from "node:assert/strict";

const { CI_RUN_ID, DEFAULT_BRANCH, GITHUB_API_URL, GITHUB_REF, GITHUB_REPOSITORY,
  GITHUB_REPOSITORY_ID, GITHUB_SHA, GH_TOKEN } = process.env;
assert(CI_RUN_ID && /^[1-9]\d*$/.test(CI_RUN_ID), "Expected a numeric CI run ID.");
assert(DEFAULT_BRANCH && GITHUB_REF === "refs/heads/" + DEFAULT_BRANCH, "Select the default branch for this workflow.");
assert(GITHUB_API_URL && GITHUB_REPOSITORY && GITHUB_REPOSITORY_ID && GITHUB_SHA && GH_TOKEN, "Missing Actions run context.");

const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${CI_RUN_ID}`, {
  redirect: "error", signal: AbortSignal.timeout(15_000),
  headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + GH_TOKEN },
});
assert(response.ok, `GitHub could not verify CI run ${CI_RUN_ID} (HTTP ${response.status}).`);
const run = await response.json();
const workflow = ".github/workflows/ci.yml";
// The Actions API can include the ref after the workflow path.
const workflowPaths = [workflow, workflow + "@" + DEFAULT_BRANCH, workflow + "@" + GITHUB_REF, workflow + "@" + GITHUB_SHA];
assert(String(run.id) === CI_RUN_ID && String(run.repository?.id) === GITHUB_REPOSITORY_ID &&
  String(run.head_repository?.id) === GITHUB_REPOSITORY_ID && workflowPaths.includes(run.path) &&
  run.event === "push" && run.head_branch === DEFAULT_BRANCH && run.head_sha === GITHUB_SHA &&
  run.status === "completed" && run.conclusion === "success",
  "Expected a successful CI push run from this repository for the selected default-branch commit.");
console.log(`Verified CI run ${CI_RUN_ID} for ${GITHUB_SHA}.`);
