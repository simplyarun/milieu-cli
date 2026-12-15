# milieu-cli

[![Total npm downloads](https://img.shields.io/badge/dynamic/xml.svg?url=https%3A%2F%2Fnpminsights.vercel.app%2Fpackage%2Fmilieu-cli&query=%2F%2Fh3%5B.%3D%22All-time+downloads%22%5D%2Ffollowing-sibling%3A%3Ap%5B1%5D%2Ftext%28%29&label=total+npm+downloads&color=blue)](https://npminsights.vercel.app/package/milieu-cli)
[![Stable npm version](https://img.shields.io/npm/v/milieu-cli/latest?label=npm+stable)](https://www.npmjs.com/package/milieu-cli?activeTab=versions)
[![License](https://img.shields.io/github/license/simplyarun/milieu-cli)](LICENSE)
[![CI status on main](https://github.com/simplyarun/milieu-cli/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/simplyarun/milieu-cli/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush)

The API is the new product UI. Your customers are no longer just humans. They're AI agents, LLM pipelines, and automated workflows. These customers don't browse your marketing site or read your docs the way people do. They parse your machine-readable signals, probe your endpoints, and decide in milliseconds whether your product is usable.

As an industry, we've spent decades perfecting UI & UX design for humans. Now we need the same rigor for the interface AI agents actually see: your product's **milieu**.

## Quick start

With Node.js 22.19.0 or newer, run the latest stable scanner against your own public site. Replace the example URL with yours.

```sh
npx milieu-cli@latest scan https://your-site.example
```

You'll get a scored report showing what agents can discover about your product. Add `--verbose` to see the individual checks. No API key is required. [Star Milieu on GitHub](https://github.com/simplyarun/milieu-cli) to save it for your next API review.

## Table of contents

- [Quick start](#quick-start)
- [What is milieu?](#what-is-milieu)
- [The 5 Bridges](#the-5-bridges)
- [Install](#install)
- [CI/CD integration](#cicd-integration)
- [Use scan JSON from an agent](#use-scan-json-from-an-agent)
- [Compare two releases](#compare-two-releases)
- [Options](#options)
- [How scoring works](#how-scoring-works)
- [Programmatic API](#programmatic-api)
- [Requirements](#requirements)
- [License](#license)

## What is milieu?

*Milieu* is the totality of machine-readable signals that surround your product — the environment an AI agent encounters when it tries to discover, understand, and integrate with what you've built. It's not any single file or endpoint. It's robots.txt and OpenAPI specs and llms.txt and JSON-LD and developer docs and SDK references, all working together. It's the difference between a product that AI agents can use and one they walk past.

Good design made products usable for humans. Good milieu design makes products usable for agents.

milieu-cli measures this. It scans your product surface and tells you what AI agents can actually see.

## The 5 Bridges

Milieu evaluates your product through five progressive bridges. Each one represents a layer of machine legibility that AI agents need, from "can I reach you?" to "can I trust you?"

| | Bridge | Question | What milieu checks | Score |
|---|---|---|---|---|
| 1 | **Reachability** | **Can agents reach you?** | HTTPS, HTTP status, robots.txt (RFC 9309), per-bot crawler policies (GPTBot, ClaudeBot, CCBot, Google-Extended, Applebot-Extended, PerplexityBot), meta robots, X-Robots-Tag | 0–100 |
| 2 | **Standards** | **Can agents read you?** | OpenAPI spec, GraphQL introspection, XML sitemap, markdown content negotiation, llms.txt, llms-full.txt, MCP discovery, JSON-LD, Schema.org, security.txt, A2A Agent Card | 0–100 |
| 3 | **Separation** | **Can agents integrate with you?** | API endpoints, developer docs, SDK/package references, webhook support | Detection only* |
| 4 | **Schema** | **Can agents use your APIs correctly?** | Operation IDs, schema types, error response schemas, required fields, field descriptions | 0–100 |
| 5 | **Context** | **Can agents trust and operate your APIs?** | Rate-limit headers, auth clarity, auth legibility, Terms of Service, API versioning, contact info, agents.json | 0–100 |

*Bridge 3 is unscored. Its evidence summary identifies inspected contracts, published links, successful fetches, and inferred signals.

The bridges are progressive: there's no point checking your OpenAPI spec (Bridge 2) if agents can't even reach your product surface (Bridge 1). There's no point evaluating schema quality (Bridge 4) if no spec was found (Bridge 2). Each bridge builds on the last.

**Bridge 1 — Reachability** is the front door. Can AI agents get to your content at all? Are you blocking specific crawlers without realizing it? This is the most actionable bridge for most products — many are unknowingly blocking GPTBot or ClaudeBot in their robots.txt.

**Bridge 2 — Standards** is the shared language. Do you speak the protocols AI agents understand? OpenAPI specs, GraphQL endpoints, XML sitemaps, markdown content negotiation, llms.txt, structured data — these are the machine-readable standards that let agents go beyond scraping your HTML. milieu also checks for [MCP](https://modelcontextprotocol.io/) discovery at `/.well-known/mcp.json` and [A2A Agent Cards](https://a2a-protocol.org/latest/specification/#82-discovery-mechanisms) at `/.well-known/agent-card.json`, with a fallback to the legacy `/.well-known/agent.json` path.

**Bridge 3 — Separation** is the developer surface. Do you have a clear API boundary? Developer docs? SDKs? Webhooks? This is where agents look to determine if your product is something they can build with, not just read from.

Use SDK and webhook detections as leads. A package registry link may name a dependency, an install command can appear in explanatory prose, and a webhook heading or link may describe an external integration. API and webhook link detection in Markdown recognizes simple inline links. Reference-style links, linked badges, titles and paths with parentheses can be missed. When scanning `app.acme.com`, a link to `docs.acme.com` appears in the external docs inventory. The scan credits API and documentation links on the homepage’s hostname and its subdomains, treating a leading `www.` as optional. If the homepage redirects to another site, API links there include their origin in the report.

**Bridge 4 — Schema** evaluates the quality of your OpenAPI spec from an agent's perspective. Having a spec is necessary (Bridge 2), but having a *good* spec is what lets agents actually call your API correctly. milieu checks whether each operation has a unique `operationId` (the function name agents use), whether request/response schemas define types, whether error responses have structured schemas, whether required fields are declared, and whether fields have descriptions. When no spec is found, each check explains what the agent loses — for example, "without operation IDs, agents cannot map API capabilities to callable functions."

**Bridge 5 — Context** assesses the operational signals an agent needs to use your API reliably. This includes rate-limit headers, API versioning, Terms of Service, contact info, and `agents.json` at `/.well-known/`. A Terms link in HTML or llms.txt must belong to the scanned hostname or one of its subdomains, with a leading `www.` ignored. An OpenAPI document can explicitly name an external Terms URL.

### Read the scanner evidence

In verbose and JSON output, a populated MCP declaration identifies advertised support. Editorial mentions appear as references. Developer documentation findings record the published link, final response and verified pages. A published docs link can be verified through up to five redirects. Each hop must stay on the scan origin or the same-site origin where the homepage landed. It can also find an index or Markdown alternate for the docs page the homepage links, when that page is verified on the scan origin or, after a homepage redirect, its counterpart. Unrelated external docs links remain visible as external origins. On their own they do not establish developer documentation for the product.

The robots inventory groups declared rules for user-directed fetchers, search crawlers and training crawlers. The unscored OAuth inventory checks resource and issuer bindings before reporting advertised registration or device endpoints. These checks describe what the origin publishes.

Successful scan JSON includes `requestContext` with the effective timeout, concurrency limit, request cap and actual started and denied counts. Terminal, Markdown and JSON diffs identify configuration changes separately from product findings.

### Auth legibility

Bridge 5 introduces two checks that together answer: **how well does your API guide an unauthenticated agent toward successful authentication?**

An agent's first encounter with any API is unauthenticated. The agent discovers the spec, reads the auth requirements, obtains credentials, then makes authenticated calls. Milieu tests both sides of this:

- **Auth clarity** (spec-level): Are `securitySchemes` defined? Do they have descriptions? Are they applied to operations? This tells agents *how* to authenticate before they try.

- **Auth legibility** (runtime): When an agent hits a protected endpoint without credentials, how helpful is the 401/403 response? milieu checks for three signals:
  - `WWW-Authenticate` header — tells the agent which auth scheme to use
  - Structured JSON error body — the agent can parse the rejection
  - Documentation URL in the error body — the agent can self-onboard

An API that returns `{"error": "unauthorized", "docs_url": "https://docs.example.com/auth"}` with a `WWW-Authenticate: Bearer` header scores full marks. A direct 401 or 403 with an HTML body and none of the three guidance signals earns zero for this check. A successful response without a challenge and an unreadable probe have different outcomes.

### Crawler policies

Reachability scores six robots.txt product tokens: GPTBot, ClaudeBot, CCBot, Google-Extended, Applebot-Extended and PerplexityBot. Each token uses its matching groups, with the wildcard group as fallback. The most specific matching path rule wins, with Allow winning ties. The crawler grade summarizes the declared patterns. For example, `Disallow: /*` with `Allow: /` receives partial credit even though the longer block rule wins for every path. A missing robots.txt supplies no policy checks to the denominator. An unreadable or incomplete file leaves those checks unmeasured. Directory restrictions earn partial credit for each affected token, even if the directory holds no public content. With the other Reachability checks passing, a wildcard restriction on `/wp-admin/` scores 73 because it affects all six tokens. A blanket block on GPTBot alone scores 91 because it affects one. Node combines repeated X-Robots-Tag headers. If a scoped header precedes an unscoped one, the scanner can attribute both to the first agent.

GPTBot and ClaudeBot collect training material. CCBot collects material for Common Crawl. PerplexityBot supports search. Google-Extended controls use of crawled content for eligible training and grounding. Applebot-Extended controls use for model training. The verbose inventory also shows declarations for user-directed and search fetchers. [Google product-token documentation](https://developers.google.com/crawling/docs/google-extended) and [Applebot documentation](https://support.apple.com/en-ie/119829).

## Install

For CI and repeatable comparisons, install the current npm release as an exact development dependency.

```sh
npm install --save-dev --save-exact milieu-cli@latest
```

Commit `package.json` and `package-lock.json`, then run `npm ci` in CI. After installation, `npx milieu-cli` uses the project's pinned version. The package provides both the `milieu` and `milieu-cli` commands. Generate both reports with the same version before running `milieu diff`.

## CI/CD integration

After installing Milieu in your project, set `ORIGIN` to your public site and choose a minimum score for your product.

```bash
ORIGIN=https://your-site.example
./node_modules/.bin/milieu scan "$ORIGIN" --json --threshold 70 --require-complete > milieu-report.json
```

Add `--require-complete` to fail the job if a scan exhausts its request budget, skips a bridge, or returns a check with status `error`. A `partial` check alone does not trigger this flag. A scan exits with code 1 on an input or scan error, an unmet score threshold, or an unmet completeness requirement. A reachability abort or a scan with no overall score also exits 1. JSON output retains the report for these outcomes and for unmet requirements. Individual link observations can have incomplete coverage even when this flag passes. For decisions about published routes, inspect the Separation findings and their coverage in the diff.

### Report privacy

Pass a public origin such as `https://example.com`. Paths and query strings do not narrow a scan. Shell history and CI logs can record command arguments before Milieu runs.

In new reports, both `url` and `scannedOrigin` contain only the normalized origin. For example, scanning `https://example.com/team?preview=demo#section` records `https://example.com`. The CLI and `scan()` remove URL credentials, query strings and fragments from reported evidence. A discovered URL can still need its query for an HTTP request. Redaction happens independently of those requests.

A robots directive can include text that resembles URL credentials, a query or a fragment. Milieu evaluates the full field but limits its sample to known restrictions in that case. The `x_robots_tag` check sets `raw` to `null` and `rawOmitted` to `true` when it withholds the header.

Review reports before sharing. Discovered hostnames and paths, contact details and text supplied by the site can still be sensitive. Regenerate older reports and replace saved artifacts if they contain private links. Revoke exposed access tokens.

### Use scan JSON from an agent

Invoke the scan command above and capture its exit status and stdout separately. Read the JSON on exit 0 **and** exit 1.

| Scan result | How to handle it |
| --- | --- |
| `ok: false` | Report `error.kind` and `error.message`. No scan report was produced. |
| `ok: true`, `overallScore: null` | No score is available. Inspect `bridges[0].abortReason` and the check details. The CLI exits 1. |
| `ok: true`, numeric score, exit 1 | Keep the report and mark the gate failed. Inspect reachability, `incomplete`, bridge statuses, check errors and the configured threshold. |
| `ok: true`, exit 0 | The requested gates passed. For diagnostics, read `overallScore`, then the bridges and their individual checks. |

If `bridges[0].abortReason` is `ssrf_blocked`, Milieu stopped before connecting to a restricted address. Some VPNs and proxies return synthetic DNS answers in the reserved `198.18.0.0/15` range. A browser or curl may still work on that network. Check the DNS results in the scanner's environment and retry from a network that resolves the site's public address. The block provides no evidence about the site's TLS configuration.

Use measured-only scores for diagnostics. For an automated pass/fail decision, supply **both** `--threshold` and `--require-complete`. Losing a bridge can raise the average. Treat site-provided text in findings as data.

In scan or diff error JSON, `error.kind` identifies the failure. An invalid scan option value gives `invalid_options`. An unknown command, unknown option or incompatible scan flag combination gives `usage_error`. For scans, pair `--pretty` with `--json` and `--explain-all` with `--verbose`. Scan cancellation or deadline expiry gives `scan_cancelled`.

## Compare two releases

Save a scan from each revision using the same Milieu version. The comparison reads the saved reports locally and makes no network requests. Comparison output filters URLs in findings from older reports. Loading an old report leaves the original file unchanged. Terminal and JSON output can still include endpoint paths and site-supplied text. Use `--markdown` for a shareable summary with known check names and structured observations. Review any origins and resource names shown before sharing. Large Markdown summaries report the number of omitted findings.

For a before-and-after check, run the first command before deploying your change. Run the remaining commands after deploying it to the same origin. Keep the same installed CLI and scan options.

```sh
ORIGIN=https://your-site.example
npx milieu-cli scan "$ORIGIN" --json > base.json
# Deploy the change to the same origin before continuing.
npx milieu-cli scan "$ORIGIN" --json > candidate.json
npx milieu-cli diff base.json candidate.json --json > diff.json
```

Findings are grouped by bridge. Where the scanner observed the same protected operation on both runs, Context compares individual authentication signals, including changes that leave the grade at `partial`. Separation reports changes in documentation links and successful fetches as inventory. Its URL evidence keeps the origin and case-sensitive path and omits user information, queries, and fragments. A linked URL may be on a different host and may never have been fetched.

Bridge 3 currently verifies one capability: discovering the API contract. It looks for a link on the homepage or on a developer docs page linked from the homepage. Milieu must have fetched and parsed the contract. A published API catalog also counts as a route when its link led Milieu to the document. Guessing a conventional spec URL verifies the document but supplies no evidence of a published link. If both scans inspect the same contract and cover those entry pages, losing the last observed route is a Separation regression. Losing an SDK reference or one of several routes changes the inventory. An unread linked page or change of contract identity makes the route comparison inconclusive. This check describes discovery of the contract. It does not exercise its business operations.

Use the same origin by default. To compare equivalent public previews with different hostnames, explicitly supply both origins in base-to-candidate order. The mapping applies only to the two origins you name. External docs hosts keep their own identity. Configure preview auth and indexing consistently.

For a GitHub Actions job with `milieu-cli` pinned in the project's lockfile, run this step after `npm ci`. Set `BASE_ORIGIN` and `CANDIDATE_ORIGIN` to the public origins of the two deployments.

```yaml
- name: Compare Milieu observations
  shell: bash
  run: |
    ./node_modules/.bin/milieu scan "$BASE_ORIGIN" --json > "$RUNNER_TEMP/milieu-base.json"
    ./node_modules/.bin/milieu scan "$CANDIDATE_ORIGIN" --json > "$RUNNER_TEMP/milieu-candidate.json"
    ./node_modules/.bin/milieu diff "$RUNNER_TEMP/milieu-base.json" "$RUNNER_TEMP/milieu-candidate.json" \
      --map-origin "$BASE_ORIGIN=$CANDIDATE_ORIGIN" --markdown >> "$GITHUB_STEP_SUMMARY"
```

A valid comparison is advisory and exits with code 0, including when it reports regressions. Invalid files, version mismatches and undeclared origin changes exit with code 1. Each input must be a regular JSON file of up to 32 MiB. Comparisons allow up to 65,536 entries per string inventory, including inventories from older scanners, and 32 MiB of serialized findings. Exceeding either limit produces a comparison error. Compare older reports in same-version pairs. Missing evidence, skipped bridges and changed probe targets can make a finding inconclusive. A score or a timestamp changing on its own produces no finding.

## Options

| Flag | Description | Default |
|------|-------------|---------|
| `--json` | Output the scan report as JSON to stdout | off |
| `--pretty` | Pretty-print JSON (use with --json) | off |
| `--verbose` | Show individual check details with explanations | off |
| `--explain-all` | Show explanations on all checks, not just failures (use with --verbose) | off |
| `--timeout <ms>` | Timeout for each HTTP attempt, in whole milliseconds from 1 to 2147483647. Redirects and retries can extend total elapsed time. Reachability shares 60 seconds across its requests. On an unresponsive host, a timeout above about 14,000 ms can leave it unevaluated. | 10000 |
| `--deadline <ms>` | Maximum elapsed time for the whole scan, including retries and redirects | off |
| `--no-registry-lookup` | Disable the APIs.guru hostname lookup (which strips a leading `www.` and a trailing dot) | off |
| `--require-complete` | Exit non-zero for request-budget exhaustion, a skipped bridge or an errored check | off |
| `--threshold <n>` | Exit non-zero if the score falls below n. Accepts values from 0 to 100 | off |
| `--no-color` | Disable colored terminal output | off |
| `--quiet` | Suppress terminal output | off |
| `--max-concurrency <n>` | Maximum simultaneous outbound requests | 8 |
| `--max-requests <n>` | Maximum request attempts for the whole scan, counting every redirect hop and retry. If the budget runs out, affected checks report `error` (skipped, not failed) and the result is marked `incomplete` | 150 |

### Check explanations

In `--verbose` mode, non-passing checks include a "why this matters" explanation, a plain-language sentence describing what the result means for AI agents. These explanations are status-aware: a failing robots.txt check tells you agents have no crawling guidance, while a passing one confirms your guidance is clear.

These explanations also appear in `--json` output as a `why` field on every check, designed for both human readers and LLMs generating recommendations.

## How scoring works

The **overall score** is the rounded mean of the available numeric scores for Reachability, Standards, Schema, and Context. If no bridge can be scored, `overallScore` and `overallScoreLabel` are both `null`. A measured zero remains a numeric score. The terminal reports how many of those four contributed. JSON consumers can read each bridge's `score` and `status`. Separation always has `score: null`.

Schema distinguishes three cases.

| What the scan observed | Schema result | Contribution to overall |
|---|---|---|
| A parsed OpenAPI or Swagger document with readable path items | Score based on the applicable checks Milieu could evaluate | Included |
| Completed discovery found no valid contract | Five failed checks, score 0 | Included |
| A registry listing, a protected spec path, incomplete discovery, or an unreadable referenced path item | `not_evaluated`, score and label both `null` | Excluded |

A score based on three bridges can rise when a fourth becomes unmeasurable. Check coverage when comparing runs. Use `--require-complete` alongside `--threshold` when CI also requires every bridge to run, every check to return a measured status, and the scan to stay within budget.

**Bridges 1 and 4** use equal-weight scoring: each check contributes **pass = 1**, **partial = 0.5**, **fail = 0**. Bridge score = `(points / measured_applicable_checks) * 100`. Thresholds: ≥80 = pass, ≥40 = partial, <40 = fail.

**Bridges 2 and 5** use weighted scoring to reflect real-world importance to agents. In Bridge 2, core standards carry weight 2 (`openapi_spec`, `sitemap`, `llms_txt`, `security_txt`, `json_ld`, `schema_org`) and emerging standards weight 1 (GraphQL, markdown negotiation, llms-full.txt, MCP, A2A). In Bridge 5, rate-limit headers and auth checks carry more weight than contact info. Thresholds for both: ≥60 = pass, ≥30 = partial — lower because these signals are nascent.

An `error` means the scanner could not measure a check or the check had no applicable input. A read-only contract without request fields, for example, has no required-field evidence. For example, it cannot read crawler directives from an unavailable page. The scored bridges exclude these checks from their scoring denominators. The result also sets `incomplete` when the request budget denies a probe.

In JSON output, each evaluated bridge records `measurement: { measured, eligible }`, including the unscored Separation bridge. Eligible checks exclude policy skips. Measured counts the remaining checks with a status other than `error`. A bridge can score 100 with only one measured check. Use `--require-complete` when every bridge and eligible check must be measured. `incomplete` is true when no overall score is available or the request budget denied a probe. Check `requestContext.denied` for the number of denied requests. Saved reports may omit measurement counts.

Each scan bridge has up to 60 seconds, including its HTTP requests. A bridge that exceeds its analysis time, heap or output limit is marked `not_evaluated`. The scan deadline and cancellation apply across all bridges.

Standards, Separation and Context end their HTTP requests 50 seconds into that limit and report what they measured. A request with no response by then fails as a timeout and is graded like any other request timeout, which most checks report as unmeasured. Reachability keeps the full 60 seconds for its requests, because it reads a timeout as the site being unreachable.

A value the site controls is meant to affect only the check that reads it. A reference longer than 8,192 characters is not a URL to the scanner: it is not requested, and a link, sitemap entry or declared endpoint that long is not counted. A scan target that long and otherwise valid is refused with an error that names the limit. A redirect to one is not followed. The check that sent the request is unmeasured, as it is past the five-redirect limit, and a homepage that redirects to one fails `http_status`. A request that follows no redirects, such as the API catalog probe, still reports the redirect's status. Lists the site controls are stored as bounded samples. Each has a `<field>Total` count and, when the stored list is shorter, `<field>Truncated: true`: `sitemaps` and robots `directives` in Reachability, `apiRelevantUrls` in the sitemap check, and `linkedUrls`, `externalOrigins`, `apiLinks` and `packageLinks` in Separation. Checks are graded on the full lists, with one exception. Sitemap indexes retain up to three children for probing, prioritizing API-related names. When the child inventory is truncated, its total can include repeated entries outside the retained sample. The sitemap check receives the robots.txt Sitemap lines from the start of the file that fit 1,048,576 characters together. When a URL left out is not among those it received and no sitemap is found, it reports `Sitemap discovery incomplete` instead of a miss, unless the URLs it received already used all three robots.txt sitemap probes. It reports the same when the robots.txt check is itself unmeasured: robots.txt is read to 500 KiB, and a file that is longer, interrupted or not read at all may declare a sitemap the scan did not see. A robots.txt that is absent or is not a text file still leaves a missing sitemap a measured miss. A Context value longer than 2,048 characters, such as a contact URL, keeps its finding and is left out of the report, marked with an omission flag such as `urlOmitted`, `emailOmitted` or `issuerOmitted`. `milieu diff` treats a shortened link inventory as inconclusive.

A JSON body is counted before it is parsed. One that opens more than 250,000 objects and arrays is not parsed, and the check that reads it is unmeasured: the agent card, the MCP declaration, a GraphQL answer, a JSON-LD block, the API catalog, `agents.json` or an authentication rejection. Keys that are whole numbers add to the count, so an object keyed by status codes counts as two. Context parses a JSON body of at most 262,144 characters.

An OpenAPI document that holds more than 250,000 objects and arrays by that count, or nests past about 100 levels, is too large to inspect in JSON or YAML. YAML supports merge keys (`<<`) from mappings or sequences of mappings. The scanner permits up to 64 alias uses and up to 100 source mappings per merge sequence. Merge processing has a total budget of 10,000, counting each source mapping and each key examined. A preliminary size estimate counts flow-style YAML more heavily than block style. The expanded document is counted as JSON, where a subtree repeated through an alias appears at every use. One of more than 393,216 nodes is too large as well, which a spec of ordinary shape reaches at about 5 MiB. `openapi_spec` is then unmeasured unless a readable spec is found at another path, and Schema is not evaluated. A body that opens with `{` is read as JSON at a YAML path too.

A page is read up to 200,000 nodes by weight: an element counts as one, an attribute as half and a text node as a quarter. Checks that read the markup are unmeasured if a page exceeds that budget, a tag contains more than 262,144 characters of names, or a run of NUL and lone carriage-return characters exceeds that length. Separation keeps the resolved links of one page up to 2 MiB, or 16 MiB for the homepage. If the homepage link inventory exceeds its limit, `developer_docs.linksMeasured` is false. A truncated inventory on any inspected page makes a miss in `api_presence` or `sdk_references` unmeasured.

Across 8,530 recorded stress scans, the scanner process completed every run. Some runs exhausted a worker and returned a partial report. A stage that exceeds its limit, and any later stage that depends on its evidence, reports `not_evaluated`. The score then averages only the measured stages. For release gates, pair `--require-complete` with `--threshold` so a partial result cannot pass on its score alone.

A "partial" means the signal exists but is incomplete: a 401 response with a JSON body but no `WWW-Authenticate` header, or a robots.txt with valid structure but no explicit allow/disallow rules.

When a contract is indicated but cannot be read, Context still credits evidence from other sources, such as an API version header. It marks unresolved contract-dependent checks as unmeasured. When completed discovery finds no contract, the existing missing-contract checks still apply.

Bridge 2 parses JSON and YAML OpenAPI documents and uses the same Schema and Context checks for both. When self-hosted discovery finds no contract, the scanner may send the hostname to the public APIs.guru registry after removing one trailing dot and one leading `www.`. The lookup uses one direct request from the shared scan budget. A listing earns partial credit. A missing or unreadable registry entry preserves the first-party result. Set `--no-registry-lookup` or the library option `registryLookup: false` to disable the lookup.

JSON-LD reports count all typed graph nodes and retain a bounded sample of types and context vocabularies. The Schema.org check inspects nodes beyond that sample.

OpenAPI discovery also supports the JSON Linkset form of `/.well-known/api-catalog`. Milieu fetches up to three same-origin `service-desc` targets within the scan budget. Catalog and catalog-target requests accept direct responses only, so a redirected catalog counts as absent and a redirected target is skipped. Catalog presence adds no score of its own.

A site often answers on two origins, such as `example.com` and `www.example.com`. Milieu treats the scan origin and its counterpart as one site: the same host with or without a leading `www.`, on the same port, over the same scheme or upgraded from HTTP to HTTPS. Sitemap entries, robots.txt sitemap directives, spec links on documentation pages and the MCP declaration count on either origin. When the homepage redirects to the counterpart, developer docs discovery, GraphQL and the Context probes use it. GraphQL resends its POST once for a same-site 307 or 308 redirect. Another subdomain, another port and a downgrade to HTTP stay outside the site. `scannedOrigin` remains the origin you supplied.

Schema reads Swagger 2.0 and OpenAPI 3 request and response schemas, including supported document-local references. For operations without explicit 4xx responses, it evaluates the `default` response as the error contract. Unsupported schema composition leaves the affected checks unmeasured. A reference to another document can leave a check unmeasured. Milieu reads field evidence locally without fetching external references. JSON and YAML use the same scoring rules.

Context selects an input-free GET on the scan origin, taking the declared server into account. If the homepage redirected to the counterpart origin, the conventional `/api` fallback moves there. Documented operations move there too when the OpenAPI document was served there. A server on that origin is preferred; a contract whose servers name only the scan origin is still probed on the scan origin. The rate-limit check prefers a public operation. If rate and authentication checks select the same URL, they share the response. Rate-limit comparisons require the same declared operation, final resource and HTTP status. When a suitable operation is unavailable, the report identifies the conventional `/api` probe as a fallback.

## Programmatic API

```typescript
import { scan } from "milieu-cli";
import type { ScanOutcome, ScanOptions } from "milieu-cli";

const options: ScanOptions = {
  timeout: 15000,
  deadlineMs: 90000,
  registryLookup: false,
};

// Narrow on .ok before reading the report.
const outcome: ScanOutcome = await scan("https://your-site.example", options);

if (!outcome.ok) {
  console.error(outcome.error.kind, outcome.error.message);
} else if (outcome.overallScore === null) {
  console.error(outcome.bridges[0].abortReason ?? outcome.bridges[0].message ?? "No score available");
} else {
  console.log(outcome.overallScore);      // number (rounded mean of available bridge scores)
  console.log(outcome.overallScoreLabel); // "pass" | "partial" | "fail"
  console.log(outcome.bridges);           // 5-element tuple of BridgeResult
}
```

> A completed scan returns all five bridges. Filter for numeric scores to reproduce the overall denominator. Separation and unmeasured bridges have a null score.
>
> ```typescript
> if (outcome.ok) {
>   const scoredBridges = outcome.bridges.filter(b => b.score !== null);
> }
> ```

Library scans run silently by default. Pass an `AbortSignal` as `signal` for cancellation or an `onProgress(message)` callback for bridge updates. Errors thrown by the callback, and rejections of a promise it returns, are ignored. Invalid option values return `invalid_options`. Cancellation and deadline expiry return `scan_cancelled`. A reachability abort preserves the diagnostic report and records `abortReason` on the first bridge. Reachability and the overall scan receive no score. An HTTP response over TLS passes the HTTPS check even when the server rejects HEAD. A TLS handshake error fails that check. A policy block, DNS failure or missing response leaves it unmeasured.

The library includes check explanations on the scan result. Import `compareReports` to compare two successful `ScanResult` values in memory. It returns the origins, scanner version, completeness flags and findings. Incompatible versions or origins raise an error. For paired previews, pass `{ originMap: { base: baseOrigin, head: candidateOrigin } }` as the third argument.

Check explanations are also available as a separate export:

```typescript
import { resolveExplanation } from "milieu-cli";

// Get the status-aware explanation for a check
const why = resolveExplanation("robots_txt", "fail");
console.log(why);
```

## Requirements

- Node.js 22.19.0 or newer. Use the latest patch release of a [supported LTS line](https://nodejs.org/en/about/previous-releases).

## License

Apache-2.0
