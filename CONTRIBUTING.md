# Contributing

See the [architecture review](docs/architecture.md) for bridge dependencies, failure behavior and proposed improvements.

## Development checks

Install dependencies with `npm ci --engine-strict`. Run `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm test`. The formatter checks the package manifest and TypeScript, ESLint and Vitest configuration. Lint covers source and scripts. The test script builds the CLI before the subprocess tests. Use `npm run test:coverage` for the coverage report.

CI runs the unit tests on Linux, macOS and Windows, audits production dependencies and tests one packed tarball on all three platforms. The repository uses GitHub's default CodeQL setup for static analysis. Dependabot checks npm dependencies and pinned GitHub Actions weekly. Review dependency changes together with the lockfile. Keep parsers at reviewed versions and pin third-party actions by full commit SHA.

Check IDs are saved-report keys. Use a unique lower-case snake_case ID for a new check, with the bridge prefix for Schema and Context. Keep existing IDs stable within a scanner version. Record scoring or ID changes in the changelog and advance the scanner version before generating comparison baselines.

## Before committing

Stage the intended changes and run `npm run check:privacy` before committing. The check scans the Git index for ignored paths, local home directories in text and email addresses in package contact fields. It prints only the reason for a failure. CI also runs it during lint. CI starts after a push, so check locally before sending anything to GitHub.

Use handles in the package manifest and a GitHub noreply address for public commits. npm publishes maintainer information from the account profile independently of the manifest and trusted publishing. Use a monitored public alias you control, [verify it in npm](https://docs.npmjs.com/managing-your-profile-settings/) and check the public package metadata after propagation. Ask [npm Support](https://www.npmjs.com/support) to review stale entries in older versions.

## Protect the release process

From a trusted checkout of `simplyarun/milieu-cli`, run `node scripts/configure-protections.ts` with an authenticated GitHub CLI to check the effective rules. The release workflow runs this read-only check before the publish job. Missing rules or an unavailable GitHub API stop the workflow.

A repository administrator can run `node scripts/configure-protections.ts --apply` to create the rules and verify them. Review any conflicts the script reports in GitHub settings. The script leaves unrelated rulesets in place and refuses to replace existing environment protections.

- Require a pull request, resolved review conversations and all nine CI checks against an up-to-date `main`. Block deletion and force pushes. Keep the expected checks synchronized with the CI matrix.
- Permit deployments to `npm-publish` only from the `main` branch. Require approval by the repository owner. With one maintainer, the owner can approve their own deployment and pull requests need no second reviewer. When another trusted reviewer is available, require independent reviews and disable self-approval. Review the administrator bypass option in GitHub's environment settings separately.

## Publish a release

Open the successful **CI** push run for the release commit on the default branch. Its native installation jobs print the SHA-256 of the tarball tested on Linux, macOS and Windows. Download the `candidate-tarball` artifact and confirm the SHA-256 of the enclosed `.tgz` matches those results.

For a public GitHub release, tag that commit with the stable package version (for example, `v0.5.1`). Attach the verified `.tgz` and include its SHA-256 digest in the release.

To publish to npm, dispatch **Publish package** on the default branch with the version in `package.json`, the numeric `ci_run_id` from that CI run's URL and the confirmed digest in `qualified_sha256`. The workflow verifies the run and commit, downloads the same artifact, and checks its digest before publishing. CI retains the artifact for seven days. Stable versions use the npm `latest` tag and prereleases use `next`.

Before first use, configure the package's npm trusted publisher for this repository, GitHub Actions workflow `release.yml`, and environment `npm-publish`. Verify the GitHub protections above before dispatching the workflow. The hosted publish job requests an OIDC token and produces npm provenance. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

## Scanner calibration cases

Submit one disputed observation per pull request. Name the capability, stage and expected check ID. Include a first-party source, a pinned record or snapshot, the review date, and the evidence that would change the finding. Document any domain alias or stage mapping before joining records.

Add one minimal, original synthetic example to the [labeled corpus](scripts/calibration/corpus.ts). Use reserved example domains and remove credentials, personal data and private hostnames. Explain whether the checked response proves the claim, rules it out at that location, or leaves it unknown. A historical aggregate row alone cannot reproduce a response trace.

Run the [offline calibration commands](docs/scanner-calibration.md#reproduce-the-measurements) against the previous and candidate packages. Include the decisive check evidence, before/after grades and new denominators in the PR. Where you adapt an upstream record or text, identify the adaptation and credit its author, pinned source and license. The [calibration notes](docs/scanner-calibration.md#sources-and-attribution) document the provenance of the current fixtures.
