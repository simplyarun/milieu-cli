# Changelog

All notable changes to milieu-cli are documented here. This project adheres to
[Semantic Versioning](https://semver.org/). Pre-1.0, breaking changes bump the
minor version.

## 0.4.1 - 2026-12-05

- Updated Commander to 15.1.0 and Chalk to 6.0.1. When a command receives too many positional arguments, its usage error now lists the values supplied.
- The interactive Journeys demo now ends with a link to star Milieu on GitHub. The npm README also links to the demo so you can share it with a teammate.
- For `milieu diff`, generate both scan reports with 0.4.1 so their scanner versions match.

## 0.4.0 - 2026-12-05

- Journeys tests whether an agent can complete a documentation or API task. Start with `npx milieu-cli journey demo` for an offline example. Live runs support OpenAI and Ollama, save the evidence behind each assertion, and report the direct API check separately from the agent's result.
- `milieu diff` compares two saved scan reports from the same scanner version. To compare releases after upgrading from 0.3.2 or a release candidate, generate both reports with 0.4.0.
- Scan reports show how many checks each stage measured. In CI, pair `--threshold` with `--require-complete` to enforce a minimum score and fail on skipped stages, errored checks or an exhausted request budget.

## 0.4.0-rc.10

- Each scan bridge runs in a worker with a 60-second wall-clock limit and a separate V8 heap. An analysis limit leaves the bridge unevaluated. An earlier whole-scan deadline or cancellation still stops the scan. Journey document and API response analysis runs in workers with a five-second limit per response.
- Evaluated bridges expose `measurement.measured` and `measurement.eligible`, including unscored Separation. The report reader accepts earlier reports without these counts and normalizes skipped scores in aborted 0.3.2 reports. Scanner diffs require the same candidate version.
- Root-level command and option errors honor `--json`. A throwing or rejecting library progress callback leaves the scan running.
- Journeys records policy `journeys-8`, including whether a required link was offered or hidden by a link limit. The report reader continues to accept archived `journeys-7` runs. Markdown linked badges now lead the actor to the badge target.
- OpenAPI discovery, Terms URL extraction and Markdown link matching avoid repeated scans of fetched text. The llms.txt link count skips destinations and titles that contain `[`.
- HTML parsing limits the nodes and formatting work a page can create, including copied attributes. The node limit is 200,000 by weight: an element or a comment counts as one node, an attribute as half and a text node as a quarter, about what each holds in memory. A tag whose own name and attribute names together pass 262,144 characters, or a doctype that long, is over the limit as well. Over-limit markup leaves dependent checks unmeasured. A Journey page that exceeds the document budget gives `DOCUMENT_LIMIT`.
- Sitemap page counts accept unprefixed `loc` entries and entries using the root element's prefix. Image and other extension locations are excluded.
- YAML OpenAPI expansion limits scale with source size. A document declaring a supported version that exceeds an inspection limit leaves discovery unmeasured if no readable spec is found. Schema avoids copying a shared parameter description for every operation and reports a document that exceeds its inspection work budget as unmeasured.
- Fetched links with oversized hostnames or labels are discarded before URL conversion. Reachability recognizes a robots.txt byte-order mark decoded as Latin-1 or Windows-1252. WebSub discovery accepts extended Link header parameters such as `title*`.
- OpenAPI and GraphQL verify authentication gates against a neighboring path. An explicit type on a composed schema counts toward schema type coverage. Docs discovery recognizes XHTML, Markdown beginning with an HTML banner and `text/x-markdown`. Context reads server-variable defaults for API versioning and recognizes a JSON:API error's `links.about` as authentication guidance.
- `milieu scan` exits 1 when Reachability is not evaluated and names the reason on stderr in text output. The CLI runs when its entry point is given without `.js`, as the `dist/cli` directory, or through a symlink beside the entry file under `--preserve-symlinks-main`. The scan spinner stays off on a terminal that reports no width.
- Connections that fail with `ECONNABORTED`, `EHOSTDOWN`, `ENETDOWN` or `EADDRNOTAVAIL` are network errors and are retried once. `EPROTO` is a TLS error. A target that fails only in these ways aborts at Reachability, and the CLI exits 1.
- A redirect on a direct-only request reports its HTTP status. A redirected `/.well-known/api-catalog` or catalog target is a measured OpenAPI miss and leaves discovery complete. A followed chain that passes the five-hop limit stays unmeasured.
- The scan origin and its counterpart count as one site: the same host with or without a leading `www.`, on the same port, over the same scheme or upgraded from HTTP to HTTPS. Sitemap entries, robots.txt sitemap directives, spec links on documentation pages and the MCP declaration are accepted on either origin. Relative spec and Swagger script references resolve against the final URL of the page or script that carries them.
- When the homepage redirects to the counterpart origin, developer docs discovery follows homepage docs links there, falls back to links on the scan origin, and lists neither origin as external. Context builds the `/api` fallback on that origin and probes documented operations there when the OpenAPI document was served there, preferring a server on that origin; a contract whose servers name only the scan origin is still probed on the scan origin. Homepage Terms links resolve against the final homepage URL and the page's first `<base href>`.
- The scanner checks URL length, document size and complexity before doing expensive work. A supported OpenAPI contract that exceeds an inspection limit leaves discovery unmeasured unless another contract can be read. Missing sitemap evidence is also unmeasured when robots.txt was truncated or unreadable.
- Link inventories and lists in check data retain bounded samples. Totals and truncation flags identify shortened lists. Later bridges reuse the homepage, llms.txt and contract evidence collected earlier in the scan.
- In 8,530 offline stress scans, no scan terminated the process. One workload intermittently exhausted a bridge's analysis budget. The report marks that bridge and any dependent bridges `not_evaluated`. The overall score averages measured bridges and may increase when a bridge is skipped. Use `--require-complete` alongside `--threshold` for a CI gate.

## 0.4.0-rc.9 (unreleased candidate)

- Reachability distinguishes absent, invalid and incomplete robots.txt files. The scored `crawler_policy_google_extended` and `crawler_policy_applebot_extended` checks replace `crawler_policy_googlebot` and `crawler_policy_bingbot`. Equivalent Allow and Disallow rules favor Allow.
- Standards reads JSON-LD graphs and checks parsed markup for structured data. Separation inventories published links, package registry references, install commands and webhook signals. A dependency or a link to an external integration can produce a detection. Docs on a sibling subdomain appear as external references. Webhook paths embedded only in scripts or JSON no longer count.
- A full security.txt pass requires a Contact URI and one future Expires timestamp. Schema evaluates default error responses and excludes inapplicable field checks. Blank response bodies, HTML fallbacks and transient probe failures no longer establish Markdown or agent-file support.
- Scan supports a whole-scan deadline, library cancellation, progress callbacks and an opt-out for the APIs.guru hostname lookup. A fatal reachability failure preserves the report and exits 1 in the CLI.
- Journeys reports the `journeys-7` policy, offers links from Markdown and text, and preserves HTML text boundaries. Link limits are explicit. Grounded runs bind their expected passage and answer to the report. Archived Journey reports remain readable.

### Compatibility

- Invalid scan option values return `invalid_options` in the library and CLI. CLI syntax errors return `usage_error`. Scan cancellation and deadline expiry return `scan_cancelled`. For scans, `--pretty` requires `--json` and `--explain-all` requires `--verbose`.
- Specify the scheme for single-label hosts with ports, for example `https://staging:8443`. An explicit HTTP(S) scheme requires `//`. Earlier versions accepted `staging:8443` and `http:example.com`.
- Reachability, Standards and Schema report null scores when they have no measured checks. Earlier versions reported zero and a failing grade.
- The exported `BridgeResult` is a type alias with read-only `id` and `name`. To extend the full union, use a type intersection. The exported `CHECK_EXPLANATIONS` object is frozen.
- HTTP failures include a `network_error` kind, and the client retains at most 64 KiB of an HTTP error body. A 429 or a `cf-mitigated: challenge` header identifies bot protection. A 403 with only a `cf-ray` header is an HTTP error. POST uses one attempt by default. Outbound requests identify themselves as `milieu-cli/<version> (+https://github.com/simplyarun/milieu-cli)`.

## [0.4.0-rc.8] - 2026-12-01

- The English name-formatting cue now distinguishes sentence-ending punctuation from dotted initials in names. Reports identify the corrected policy as `journeys-6`.

## [0.4.0-rc.7] - 2026-12-01

- Journey actors receive examples for reading a documented API and citing its response. For name questions, the runner can point out the distinction between a name and a descriptive category in the visible passage. Reports identify this policy as `journeys-5`.

## [0.4.0-rc.6] - 2026-12-01

- When a model tries to read a previously linked documentation page as an API call and supplies invalid navigation evidence, the existing correction now includes the page’s advertised link ID. Runs record the updated actor policy as `journeys-4`.

## [0.4.0-rc.5] - 2026-12-01

- API cases can require a visible quickstart instruction before the actor's cited API request. The new `api.docs_excerpt` assertion links the page and API evidence in a v2 run report. The direct API control continues to check the payload independently.
- Add offline `journey inspect`, actor counts and direct-control changes in `journey compare`, and a packaged first-run guide with three synthetic credential-onboarding cases. Archived v1 run pairs remain comparable.
- A populated MCP declaration earns the existing one point. Malformed declarations formerly receiving a full point and editorial references formerly receiving half a point earn zero. Incomplete probes are unmeasured. Documentation inventory distinguishes verified docs from homepage fallbacks, login pages and incomplete responses, and checks the first published same-origin documentation location for an index and Markdown.
- Verbose and JSON scanner output include declared robots rules by fetcher purpose and OAuth metadata advertised by a protected operation. These observations are unscored. Scan reports record effective request settings and counters. Scanner diffs identify configuration changes separately.

## [0.4.0-rc.4] - 2026-12-01

- Journeys gives the model action-specific guidance for navigation, API reads and citations. A rejected decision records a bounded reason, and the model gets one correction within the existing budget.
- The new Journey runner policy distinguishes RC4 reports from earlier live runs during comparison. Exact-answer checks and direct API control gates retain their existing behavior.

## [0.4.0-rc.3] - 2026-11-30

- Add six Journey commands for a scripted offline demo, case creation and validation, provider setup, scoped live execution, and offline comparison.
- Track cited evidence for grounded answers and API reads. Report the independent API control alongside actor outcomes. The comparison gate identifies a matched direct control changing from pass to fail.
- Add opt-in cancellation, public-only address checks and single-attempt product reads for Journeys. Existing scanner transport defaults and public package exports are preserved.
- Include synthetic fixture generation and native package-install checks. Tested provider identities and platform results are recorded separately in the release qualification record.

## [0.4.0-rc.2] - 2026-11-25

- Schema evaluates document-local OpenAPI 3 references in paths, parameters, requests and responses. Moving an operation into a reusable Path Item preserves its Schema checks and callback evidence. Unread references leave dependent observations unmeasured.
- Context resolves declared server URLs and inherited parameters before choosing an authentication or rate-limit probe. Rate-limit comparisons require the same measured GET, final responder and HTTP status. Redirects to login pages and partial responses leave the probe unmeasured.
- Markdown comparisons for public CI summaries use structured observations and a size limit. Detailed local comparisons remain available in terminal and JSON output.
- The report reader accepts Unicode byte-order marks in files saved by editors and Windows shells.

## 0.4.0-rc.1 (undated local candidate)

- Separation summarizes linked, fetched, inspected, and inferred evidence in the terminal and JSON. It remains unscored.
- Diff identifies loss of the last observed published link to the same verified API contract within the checked homepage and docs. It reports optional surface changes as inventory and insufficient evidence as inconclusive.
- Schema returns a null score when contract discovery is incomplete or a detected contract could not be inspected. The overall remains the rounded mean of measured bridge scores. The terminal displays its coverage. Context preserves independent observations when a contract cannot be read.
- Schema reads Swagger 2.0 request parameters, form fields, direct response schemas, and local references. Context recognizes Swagger base paths when looking for versioning and selecting probe URLs.

## 0.4.0-rc.0 (undated local candidate)

- Compare two saved scan reports with `milieu diff` or the TypeScript `compareReports` API. Terminal, JSON, and Markdown output identify changed observations under the five bridges.
- Auth checks report the selected operation, final response location, status, and guidance signals. Documentation inventory distinguishes linked paths from fetched destinations. Both can report inconclusive changes when observations differ in coverage.
- Standards parses YAML and JSON OpenAPI contracts through the same validation path and can discover descriptions from a same-origin API catalog. Schema identifies an uninspectable contract separately from a missing one.
- Add `scan --require-complete` for CI. A request budget exhausted during OpenAPI discovery no longer produces five apparent schema failures. An unavailable llms.txt probe is distinguished from a measured absence.

## [0.3.2] - 2026-11-24

**Requires Node.js 22.19.0 or newer.** Upgrade Node before installing this release on an older runtime.

### Fixed

- **Scans no longer fail every request (every site collapsed to the same
  score).** The DNS-pinning dispatcher added in 0.3.0 handed an
  external-`undici` `Agent` to Node's global `fetch`, which is backed by Node's
  *internal* undici. When the two undici versions' request-handler contracts
  diverge (as on Node 25), every `fetch` throws `UND_ERR_INVALID_ARG` before it
  reaches the network — so all network-backed checks failed and, thanks to
  monotone scoring, every site bottomed out at the same low score instead of
  erroring visibly. The client now uses undici's own `fetch`, version-matched to
  the dispatcher, so SSRF connection-pinning works end-to-end on every supported
  Node. Also fixes the pinned DNS lookup to return an array on the Happy-Eyeballs
  (`{ all: true }`) path, which otherwise failed with "Invalid IP address". A new
  real-transport regression test (loopback server, unmocked fetch) now exercises
  the actual socket path so a future version mismatch fails CI, not production.

- Corrected the Node.js minimum to 22.19.0, aligned the lockfile with the
  package, and updated dependencies with published security fixes. CI builds
  and tests the minimum version and the maintained Node 22, 24, and 26 lines.
- Fixed address validation for IPv6 and redirects, and restricted URLs
  derived from OpenAPI operation paths to the scanned origin. Terminal output
  escapes or neutralizes control characters in site-provided text.
- Fixed HTTPS and crawler grading, sitemap detection, and A2A Agent Card
  discovery. An aborted scan now marks the remaining bridges as skipped.
- Invalid timeout, request limit and threshold values now produce errors
  before scanning. This prevents a mistyped threshold from passing a CI check.
- Developer documentation detection now checks the path of each link. Relative
  and off-site documentation links count, while a path mentioned only in a query
  string or another HTML attribute no longer earns credit.

## [0.3.1] - 2026-07-19

### Fixed

- **Auth-legibility and rate-limit checks can now actually pass.** `httpGet`
  collapsed every 4xx/5xx into a headerless failure, so the auth-legibility
  check (which grades a 401/403's `WWW-Authenticate` header, JSON error body,
  and docs URL) and the rate-limit check (which reads rate-limit headers) could
  never reach their pass paths against a real server — both were effectively
  dead. `HttpFailure` now carries the response (`{ status, headers, body }`)
  for reachable 4xx/5xx and bot-protected responses, and both checks grade it.
  A 401/403 is now reported as a gradeable rejection rather than "could not
  reach"; genuine network failures (dns, timeout, ssrf, …) still are.

## [0.3.0] - 2026-07-19

### Breaking

- **`scan()` no longer throws.** It now returns a discriminated `ScanOutcome`
  union (`ScanResult` with `ok: true`, or `ScanFailure` with `ok: false` and an
  `error: { kind, message }`), mirroring the HTTP client's `HttpResponse`.
  Narrow on `.ok` before reading a result. Invalid URLs and unexpected scan
  failures are now returned, not thrown.
- **`ScanResult` gained a required `ok: true` field** (the union discriminant)
  plus the `scannedOrigin: string` and `incomplete: boolean` fields added
  during hardening. Consumers constructing or asserting `ScanResult` literals
  must include them.
- **`HttpErrorKind` gained `request_budget_exhausted`.** Exhaustive switches
  over the union must handle it.
- **WebMCP check removed.** The `standards_webmcp` check double-scored the same
  `/.well-known/mcp.json` artifact as the MCP discovery check (and WebMCP, as a
  W3C browser-side JS API, has no well-known URL). MCP discovery
  (`mcp_endpoint`) is now the single scored signal for that file. Bridge 2 has
  11 checks instead of 12.

### Changed

- **Scoring is now monotone** — adding a machine-readable signal can only raise
  your score, never lower it. Bridge 4 (Schema) scores `0` over a fixed 5-check
  denominator when no OpenAPI spec is found (previously `null`/excluded), and
  Bridge 5 (Context) uses a fixed denominator so spec-gated checks fail rather
  than being excused. Overall score is the average of Bridges 1, 2, 4, and 5;
  only Bridge 3 (detection-only) is excluded.
- **Budget-exhausted checks report `error` and are excluded from scoring** — a
  probe skipped because the scan request budget ran out no longer counts as a
  failure in the numerator or denominator, and the result is flagged
  `incomplete`.
- **User-Agent now derives from the package version** (`milieu-cli/<version>`)
  instead of a hardcoded, stale string.

### Added

- **Scan-wide request budget.** New `--max-concurrency` (default 8) and
  `--max-requests` (default 150) flags and `ScanOptions` fields cap outbound
  requests per scan, counting every redirect hop and retry. Invalid values are
  rejected. See `ScanResult.incomplete` and `scannedOrigin`.
- **Gzipped sitemaps** are downloaded through the SSRF-guarded HTTP client with
  a 10 MiB decompression cap (previously raw `fetch` with no cap).
- **APIs.guru registry fallback** for OpenAPI discovery — catches specs
  published to a public registry rather than self-hosted.

### Security

- **DNS-rebinding TOCTOU closed.** Every request now pins its socket to the IP
  that SSRF validation approved (undici dispatcher with a fixed
  `connect.lookup`), so a hostname can no longer resolve to a public IP for the
  validator and a private one for the actual connection. Adds `undici` as a
  runtime dependency.
- Gzip sitemap downloads now go through the same SSRF, redirect, timeout, and
  budget controls as every other request, and decompression is bounded to
  prevent gzip-bomb memory exhaustion.

[0.4.0-rc.8]: https://github.com/simplyarun/milieu-cli/compare/d124780...7f910dd
[0.4.0-rc.7]: https://github.com/simplyarun/milieu-cli/compare/1c8cc68...d124780
[0.4.0-rc.6]: https://github.com/simplyarun/milieu-cli/compare/02a4e15...1c8cc68
[0.4.0-rc.5]: https://github.com/simplyarun/milieu-cli/compare/7a4748a...02a4e15
[0.4.0-rc.4]: https://github.com/simplyarun/milieu-cli/compare/04ff746...7a4748a
[0.4.0-rc.3]: https://github.com/simplyarun/milieu-cli/compare/a467032...04ff746
[0.4.0-rc.2]: https://github.com/simplyarun/milieu-cli/compare/v0.3.2...a467032
[0.3.2]: https://github.com/simplyarun/milieu-cli/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/simplyarun/milieu-cli/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/simplyarun/milieu-cli/compare/v0.2.4...v0.3.0
