# Contributing

See the [architecture review](docs/architecture.md) for bridge dependencies, failure behavior and proposed improvements.

## Development checks

Install dependencies with `npm ci --engine-strict`. Run `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm test`. The formatter checks the package manifest and TypeScript, ESLint and Vitest configuration. Lint covers source and scripts. The test script builds the CLI before the subprocess tests. Use `npm run test:coverage` for the coverage report.

CI runs the unit tests on Linux, macOS and Windows, audits production dependencies and tests one packed tarball on all three platforms. The repository uses GitHub's default CodeQL setup for static analysis. Dependabot checks npm dependencies and pinned GitHub Actions weekly. Review dependency changes together with the lockfile. Keep parsers at reviewed versions and pin third-party actions by full commit SHA.

Check IDs are saved-report keys. Use a unique lower-case snake_case ID for a new check, with the bridge prefix for Schema and Context. Keep existing IDs stable within a scanner version. Record scoring or ID changes in the changelog and advance the scanner version before generating comparison baselines.

## Publish a release

Open the successful **CI** push run for the release commit on the default branch. Its native installation jobs print the SHA-256 of the tarball tested on Linux, macOS and Windows. Download the `candidate-tarball` artifact and confirm the SHA-256 of the enclosed `.tgz` matches those results.

For a public GitHub release, tag that commit with the stable package version (for example, `v0.5.1`). Attach the verified `.tgz` and include its SHA-256 digest in the release.

To publish to npm, dispatch **Publish package** on the default branch with the version in `package.json`, the numeric `ci_run_id` from that CI run's URL and the confirmed digest in `qualified_sha256`. The workflow verifies the run and commit, downloads the same artifact, and checks its digest before publishing. CI retains the artifact for seven days. Stable versions use the npm `latest` tag and prereleases use `next`.

Before first use, configure the package's npm trusted publisher for this repository, GitHub Actions workflow `release.yml`, and environment `npm-publish`. Configure reviewers for that environment to control publication. The hosted publish job requests an OIDC token and produces npm provenance. [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

## Scanner calibration cases

Submit one disputed observation per pull request. Name the capability, stage and expected check ID. Include a first-party source, a pinned record or snapshot, the review date, and the evidence that would change the finding. Document any domain alias or stage mapping before joining records.

Add one minimal, original synthetic example to the [labeled corpus](scripts/calibration/corpus.ts). Use reserved example domains and remove credentials, personal data and private hostnames. Explain whether the checked response proves the claim, rules it out at that location, or leaves it unknown. A historical aggregate row alone cannot reproduce a response trace.

Run the [offline calibration commands](docs/scanner-calibration.md#reproduce-the-measurements) against the previous and candidate packages. Include the decisive check evidence, before/after grades and new denominators in the PR. Where you adapt an upstream record or text, identify the adaptation and credit its author, pinned source and license. The [calibration notes](docs/scanner-calibration.md#sources-and-attribution) document the provenance of the current fixtures.
