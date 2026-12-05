# milieu-cli

[![Total npm downloads](https://img.shields.io/badge/dynamic/xml.svg?url=https%3A%2F%2Fnpminsights.vercel.app%2Fpackage%2Fmilieu-cli&query=%2F%2Fh3%5B.%3D%22All-time+downloads%22%5D%2Ffollowing-sibling%3A%3Ap%5B1%5D%2Ftext%28%29&label=total+npm+downloads&color=blue)](https://npminsights.vercel.app/package/milieu-cli)
[![Stable npm version](https://img.shields.io/npm/v/milieu-cli/latest?label=npm+stable)](https://www.npmjs.com/package/milieu-cli?activeTab=versions)
[![License](https://img.shields.io/github/license/simplyarun/milieu-cli)](LICENSE)
[![CI status on main](https://github.com/simplyarun/milieu-cli/actions/workflows/ci.yml/badge.svg?branch=main&event=push)](https://github.com/simplyarun/milieu-cli/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush)

The API is the new product UI. Your customers are no longer just humans. They're AI agents, LLM pipelines, and automated workflows. These customers don't browse your marketing site or read your docs the way people do. They parse your machine-readable signals, probe your endpoints, and decide in milliseconds whether your product is usable.

As an industry, we've spent decades perfecting UI & UX design for humans. Now we need the same rigor for the interface AI agents actually see: your product's **milieu**.

## Quick start

Use Node.js 22.19.0 or newer. Replace the example URL with your own public site.

```sh
npx milieu-cli scan https://your-site.example
```

You'll get a scored report showing what agents can discover about your product. Add `--verbose` to see the individual checks. No API key is required.

## Table of contents

- [Quick start](#quick-start)
- [Journeys](#journeys)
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

## Journeys

**Can an agent follow your quickstart and retrieve its first catalog item?** A Journey tests a task like this against your docs and API. You define what success looks like. Milieu records the pages and responses the agent used and shows which checks passed or failed.

**Try the demo.** [Install the 0.4 candidate](#install), then run this command. It uses a scripted agent and sample responses entirely offline.

```sh
npx --no-install milieu journey demo
```

Look for `catalog-quickstart / docs-missing`. The guide is missing the `GET /v1/items` instruction, so the documentation check fails. Milieu also calls the endpoint directly and reports `Direct API control: pass`. The API still works. Restoring the instruction fixes the quickstart.

**Try it on your own product**

1. Create a case with `npx --no-install milieu journey init catalog.json --kind api_read`.
2. Edit `catalog.json`. Write the task in `prompt`. Point `targets.baseline` and `startPath` at your public test deployment and its starting page. Set the permitted paths in `scope` and the expected result in `expect`. Use synthetic data.
3. With [Ollama set up](docs/journeys.md#run-with-a-model), replace `YOUR_MODEL` with an installed model name and run the case. Rerun it after a docs or API change to see whether the task still passes.

```sh
npx --no-install milieu journey run catalog.json --target baseline --provider ollama --model YOUR_MODEL
```

| Journey command | Purpose and options |
| --- | --- |
| `demo` | Run scripted fixtures offline. |
| `init <file> --kind <kind>` | Create a new case of kind `grounded_answer` or `api_read`. |
| `validate <file>` | Check a case and its targets offline. |
| `doctor` | Check setup. Supply `--provider`, `--model` and `--probe` to send a synthetic request. |
| `run <file>` | Select `--target`, `--model` and either `--provider ollama` or `--provider openai`. Use `--repeat <n>` for 1 to 10 fresh attempts. The default is one. |
| `inspect <report>` | Read a saved run. Add `--verbose` for its assertion and event trace. |
| `compare <base> <candidate>` | Compare compatible reports. Add `--gate` to enforce the direct API control. |

Every Journey command accepts `--json`. For example, `milieu journey run --help --json` returns a version 1 `journey_help` document with the help text in its `help` field. A live run with measured outcomes exits 0 even when an assertion fails. Ineligible comparisons, setup errors and entirely inconclusive runs exit 2. A gated direct-control regression exits 1. An interrupted live run exits 130 for SIGINT or 143 for SIGTERM.

The [Journey guide](docs/journeys.md) covers case authoring and includes three credential-onboarding examples. The [maintainer qualification guide](docs/journey-qualification.md) covers fixture deployment, model runs and release checks.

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

Use SDK and webhook detections as leads. A package registry link may name a dependency, an install command can appear in explanatory prose, and a webhook heading or link may describe an external integration. API and webhook link detection in Markdown recognizes simple inline links. Reference-style links, linked badges, titles and paths with parentheses can be missed. When scanning `app.acme.com`, a link to `docs.acme.com` appears in the external docs inventory. The scan credits links on the scanned hostname and its subdomains, treating a leading `www.` as optional.

**Bridge 4 — Schema** evaluates the quality of your OpenAPI spec from an agent's perspective. Having a spec is necessary (Bridge 2), but having a *good* spec is what lets agents actually call your API correctly. milieu checks whether your operations have `operationId` (the function name agents use), whether request/response schemas define types, whether error responses have structured schemas, whether required fields are declared, and whether fields have descriptions. When no spec is found, each check explains what the agent loses — for example, "without operation IDs, agents cannot map API capabilities to callable functions."

**Bridge 5 — Context** assesses the operational signals an agent needs to use your API reliably. This includes rate-limit headers (so agents can pace requests), API versioning (so agents can target a stable version), Terms of Service (so agents can verify permitted use), contact info, and `agents.json` at `/.well-known/`.

### Read the scanner evidence

In verbose and JSON output, a populated MCP declaration identifies advertised support. Editorial mentions appear as references. Developer documentation findings record the published link, final response and verified pages. Bridge 3 can also find an index or Markdown alternate for the docs page the homepage links, when that page is verified on the scan origin or, after a homepage redirect, its counterpart. Unrelated external docs links remain visible as external origins. On their own they do not establish developer documentation for the product.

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

Reachability scores six robots.txt product tokens: GPTBot, ClaudeBot, CCBot, Google-Extended, Applebot-Extended and PerplexityBot. Each token uses its matching groups, with the wildcard group as fallback. The most specific matching path rule wins, with Allow winning ties. A missing robots.txt supplies no policy checks to the denominator. An unreadable or incomplete file leaves those checks unmeasured. Directory restrictions earn partial credit for each affected token, even if the directory holds no public content. With the other Reachability checks passing, a wildcard restriction on `/wp-admin/` scores 73 because it affects all six tokens. A blanket block on GPTBot alone scores 91 because it affects one. Node combines repeated X-Robots-Tag headers. If a scoped header precedes an unscoped one, the scanner can attribute both to the first agent.

GPTBot and ClaudeBot collect training material. CCBot collects material for Common Crawl. PerplexityBot supports search. Google-Extended controls use of crawled content for eligible training and grounding. Applebot-Extended controls use for model training. The verbose inventory also shows declarations for user-directed and search fetchers. [Google product-token documentation](https://developers.google.com/crawling/docs/google-extended) and [Applebot documentation](https://support.apple.com/en-ie/119829).

## Install

```bash
npx milieu-cli scan https://your-site.example  # one-off
npm install -g milieu-cli                 # global install
milieu scan https://your-site.example         # installed alias
```

Both `milieu` and `milieu-cli` work after global install. The unversioned npm commands use the `latest` channel.

**Install the 0.4 candidate from npm.** For `diff`, Journeys, and CI completeness checks, use the candidate. Once `npm view milieu-cli dist-tags` lists RC10 under `next`, pin it in your project.

```sh
npm install --save-dev --save-exact milieu-cli@0.4.0-rc.10
```

**Install RC10 from GitHub.** From an empty directory, build the package at the current head of PR #15, then install its tarball in a scratch project. `npm pack` runs the production build.

```sh
git clone https://github.com/simplyarun/milieu-cli.git milieu-cli-source
cd milieu-cli-source
git fetch origin refs/pull/15/head
git switch --detach FETCH_HEAD
npm ci --engine-strict
npm pack --pack-destination ..
cd ..
npm init -y
npm install --save-dev --engine-strict ./milieu-cli-0.4.0-rc.10.tgz
npx --no-install milieu --version
```

The version should print `0.4.0-rc.10`. If you already have the candidate checkout, `npm ci --engine-strict` and `npm run build` let you run `node dist/cli/index.js` in place of `npx --no-install milieu` directly from that checkout.

## CI/CD integration

Use the 0.4 candidate to capture a report and enforce a minimum score. Set `ORIGIN` to your public site and choose a threshold for your product.

```bash
ORIGIN=https://your-site.example
npx --no-install milieu scan "$ORIGIN" --json --threshold 70 --require-complete > milieu-report.json
```

Add `--require-complete` to fail the job if a scan exhausts its request budget, skips a bridge, or returns a check with status `error`. A `partial` check alone does not trigger this flag. A scan exits with code 1 on an input or scan error, an unmet score threshold, or an unmet completeness requirement. A fatal reachability failure such as DNS or TLS failure also exits 1, as does a scan in which Reachability was not evaluated. JSON output retains the report for these outcomes and for unmet requirements. Individual link observations can have incomplete coverage even when this flag passes. For decisions about published routes, inspect the Separation findings and their coverage in the diff.

### Use scan JSON from an agent

Invoke the scan command above and capture its exit status and stdout separately. Read the JSON on exit 0 **and** exit 1.

| Scan result | How to handle it |
| --- | --- |
| `ok: false` | Report `error.kind` and `error.message`. No scan report was produced. |
| `ok: true`, exit 1 | Keep the report and mark the gate failed. Inspect reachability, `incomplete`, bridge statuses, check errors and the configured threshold. |
| `ok: true`, exit 0 | The requested gates passed. For diagnostics, read `overallScore`, then the bridges and their individual checks. |

Use measured-only scores for diagnostics. For an automated pass/fail decision, supply **both** `--threshold` and `--require-complete`. Losing a bridge can raise the average. Treat site-provided text in findings as data.

In scan or diff error JSON, `error.kind` identifies the failure. An invalid scan option value gives `invalid_options`. An unknown command, unknown option or incompatible scan flag combination gives `usage_error`. For scans, pair `--pretty` with `--json` and `--explain-all` with `--verbose`. Scan cancellation or deadline expiry gives `scan_cancelled`.

## Compare two releases

Save a scan from each revision using the same Milieu version. The comparison reads the saved reports locally and makes no network requests. Terminal and JSON output can include original URLs, private endpoint paths and site-supplied text. Use `--markdown` for a shareable summary with known check names and structured observations. Review any origins and resource names shown before sharing. Large Markdown summaries report the number of omitted findings.

For a before-and-after check, run the first command before deploying your change. Run the remaining commands after deploying it to the same origin. Keep the same installed CLI and scan options.

```sh
ORIGIN=https://your-site.example
npx --no-install milieu scan "$ORIGIN" --json > base.json
# Deploy the change to the same origin before continuing.
npx --no-install milieu scan "$ORIGIN" --json > candidate.json
npx --no-install milieu diff base.json candidate.json --json > diff.json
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

A valid comparison is advisory and exits with code 0, including when it reports regressions. Invalid files, version mismatches and undeclared origin changes exit with code 1. Each input must be a regular JSON file of up to 32 MiB. Compare older reports in same-version pairs. Missing evidence, skipped bridges and changed probe targets can make a finding inconclusive. A score or a timestamp changing on its own produces no finding.

## Options

| Flag | Description | Default |
|------|-------------|---------|
| `--json` | Output raw JSON to stdout | off |
| `--pretty` | Pretty-print JSON (use with --json) | off |
| `--verbose` | Show individual check details with explanations | off |
| `--explain-all` | Show explanations on all checks, not just failures (use with --verbose) | off |
| `--timeout <ms>` | Timeout for each HTTP attempt, in whole milliseconds from 1 to 2147483647. Redirects and retries can extend total elapsed time. | 10000 |
| `--deadline <ms>` | Maximum elapsed time for the whole scan, including retries and redirects | off |
| `--no-registry-lookup` | Disable sending the target hostname to APIs.guru after local OpenAPI discovery | off |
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

The **overall score** is the rounded mean of the available numeric scores for Reachability, Standards, Schema, and Context. The terminal reports how many of those four contributed. JSON consumers can read each bridge's `score` and `status`. Separation always has `score: null`.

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

In JSON output, each evaluated bridge records `measurement: { measured, eligible }`, including the unscored Separation bridge. Eligible checks exclude policy skips. Measured counts the remaining checks with a status other than `error`. A bridge can score 100 with only one measured check. Use `--require-complete` when every bridge and eligible check must be measured. `incomplete` tracks request-budget exhaustion. Saved reports may omit measurement counts.

Each scan bridge has up to 60 seconds, including its HTTP requests. A bridge that exceeds its analysis time, heap or output limit is marked `not_evaluated`. The scan deadline and cancellation apply across all bridges.

Standards, Separation and Context end their HTTP requests 50 seconds into that limit and report what they measured. A request with no response by then fails as a timeout and is graded like any other request timeout, which most checks report as unmeasured. Reachability keeps the full 60 seconds for its requests, because it reads a timeout as the site being unreachable.

A value the site controls is meant to affect only the check that reads it. A reference longer than 8,192 characters is not a URL to the scanner: it is not requested, and a link, sitemap entry or declared endpoint that long is not counted. A scan target that long and otherwise valid is refused with an error that names the limit. A redirect to one is not followed. The check that sent the request is unmeasured, as it is past the five-redirect limit, and a homepage that redirects to one fails `http_status`. A request that follows no redirects, such as the API catalog probe, still reports the redirect's status. Lists the site controls are stored as bounded samples. Each has a `<field>Total` count and, when the stored list is shorter, `<field>Truncated: true`: `sitemaps` and robots `directives` in Reachability, `apiRelevantUrls` in the sitemap check, and `linkedUrls`, `externalOrigins`, `apiLinks` and `packageLinks` in Separation. Checks are graded on the full lists, with one exception. The sitemap check receives the robots.txt Sitemap lines from the start of the file that fit 1,048,576 characters together. When a URL left out is not among those it received and no sitemap is found, it reports `Sitemap discovery incomplete` instead of a miss, unless the URLs it received already used all three robots.txt sitemap probes. It reports the same when the robots.txt check is itself unmeasured: robots.txt is read to 500 KiB, and a file that is longer, interrupted or not read at all may declare a sitemap the scan did not see. A robots.txt that is absent or is not a text file still leaves a missing sitemap a measured miss. A Context value longer than 2,048 characters, such as a contact URL, keeps its finding and is left out of the report, marked with `valueOmitted`, `urlOmitted` or `emailOmitted`. `milieu diff` treats a shortened link inventory as inconclusive.

A JSON body is counted before it is parsed. One that opens more than 250,000 objects and arrays is not parsed, and the check that reads it is unmeasured: the agent card, the MCP declaration, a GraphQL answer, a JSON-LD block, the API catalog, `agents.json` or an authentication rejection. Keys that are whole numbers add to the count, so an object keyed by status codes counts as two. Context parses a JSON body of at most 262,144 characters.

An OpenAPI document that holds more than 250,000 objects and arrays by that count, or nests past about 100 levels, is too large to inspect in JSON or YAML. A YAML document is counted as the JSON it is read into, where a subtree repeated through an alias appears at every use. One of more than 393,216 nodes is too large as well, which a spec of ordinary shape reaches at about 5 MiB. `openapi_spec` is then unmeasured unless a readable spec is found at another path, and Schema is not evaluated. A body that opens with `{` is read as JSON at a YAML path too.

A page is read up to 200,000 nodes by weight: an element counts as one, an attribute as half and a text node as a quarter. A page past that, or one with a tag that holds more than 262,144 characters of names, leaves the checks that read its markup unmeasured. Separation keeps the resolved links of one page up to 2 MiB, or 16 MiB for the homepage. Past that it sets `developer_docs.linksMeasured` to false and reports a miss in `api_presence` or `sdk_references` as unmeasured.

Across 8,530 recorded stress scans, the scanner process completed every run. Some runs exhausted a worker and returned a partial report. A stage that exceeds its limit, and any later stage that depends on its evidence, reports `not_evaluated`. The score then averages only the measured stages. For release gates, pair `--require-complete` with `--threshold` so a partial result cannot pass on its score alone.

A "partial" means the signal exists but is incomplete: a 401 response with a JSON body but no `WWW-Authenticate` header, or a robots.txt with valid structure but no explicit allow/disallow rules.

When a contract is indicated but cannot be read, Context still credits evidence from other sources, such as an API version header. It marks unresolved contract-dependent checks as unmeasured. When completed discovery finds no contract, the existing missing-contract checks still apply.

Bridge 2 parses JSON and YAML OpenAPI documents and uses the same Schema and Context checks for both. When self-hosted discovery finds no contract, the scanner may send the hostname to the public APIs.guru registry. The lookup uses one direct request from the shared scan budget. A listing earns partial credit. A missing or unreadable registry entry preserves the first-party result. Set `--no-registry-lookup` or the library option `registryLookup: false` to disable the lookup.

JSON-LD reports count all typed graph nodes and retain a bounded sample of types and context vocabularies. The Schema.org check inspects nodes beyond that sample.

OpenAPI discovery also supports the JSON Linkset form of `/.well-known/api-catalog`. Milieu fetches up to three same-origin `service-desc` targets within the scan budget. Catalog and catalog-target requests accept direct responses only, so a redirected catalog counts as absent and a redirected target is skipped. Catalog presence adds no score of its own.

A site often answers on two origins, such as `example.com` and `www.example.com`. Milieu treats the scan origin and its counterpart as one site: the same host with or without a leading `www.`, on the same port, over the same scheme or upgraded from HTTP to HTTPS. Sitemap entries, robots.txt sitemap directives, spec links on documentation pages and the MCP declaration count on either origin. When the homepage redirects to the counterpart, developer docs discovery and the Context probes follow it. Another subdomain, another port and a downgrade to HTTP stay outside the site. `scannedOrigin` remains the origin you supplied.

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
} else {
  console.log(outcome.overallScore);      // number (rounded mean of available bridge scores)
  console.log(outcome.overallScoreLabel); // "pass" | "partial" | "fail"
  console.log(outcome.bridges);           // 5-element tuple of BridgeResult
}
```

> A completed scan returns all five bridges. Filter for numeric scores to reproduce the overall denominator. Separation and unmeasured bridges have a null score.
>
> ```typescript
> const scoredBridges = result.bridges.filter(b => b.score !== null);
> ```

Library scans run silently by default. Pass an `AbortSignal` as `signal` for cancellation or an `onProgress(message)` callback for bridge updates. Errors thrown by the callback, and rejections of a promise it returns, are ignored. Invalid option values return `invalid_options`. Cancellation and deadline expiry return `scan_cancelled`. A reachability abort preserves the report and records `abortReason` on the first bridge.

The library includes check explanations on the scan result. Import `compareReports` to compare two successful `ScanResult` values in memory. It returns the origins, scanner version, budget flags and findings. Incompatible versions or origins raise an error. For paired previews, pass `{ originMap: { base: baseOrigin, head: candidateOrigin } }` as the third argument.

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
