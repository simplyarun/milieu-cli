# Security Policy

## Supported Versions

Only the latest published version receives security patches. Given the project's pre-1.0 stage, fixes ship as new releases rather than backports.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report privately through [GitHub private vulnerability reporting](https://github.com/simplyarun/milieu-cli/security/advisories/new). You can also email **regents_lotus9w@icloud.com**. Include the following details.

- A description of the vulnerability
- Steps to reproduce or a proof-of-concept
- The affected version(s)
- Any suggested fix (optional but appreciated)

You should receive an acknowledgment within **5 business days**. We aim to provide a substantive response (confirmation, request for more info, or fix timeline) within **14 days**.

If the vulnerability is accepted, we will:
1. Develop and test a fix privately
2. Publish a patched release to npm
3. File a [GitHub Security Advisory](https://github.com/simplyarun/milieu-cli/security/advisories) so `npm audit` picks it up automatically
4. Credit the reporter in the release notes (unless you prefer anonymity)

If declined, we will explain why we do not consider it a vulnerability.

### Disclosure Timeline

Vulnerabilities are disclosed publicly at the earlier of:
- **90 days** after the initial report, or
- **7 days after the patch release**, giving users time to upgrade before exploit details are public

If a fix requires more time, we will negotiate a revised timeline with the reporter.

## Journey cases and reports

Only run live cases against approved public synthetic fixtures. Review the prompt, scopes, expectations and every target before supplying a model. Journeys allows static documentation reads and exact, unauthenticated HTTPS GET paths. Each attempt pins the connection to a validated public address. Redirects are refused. The executor checks every proposed action. Model output and product content are untrusted input.

The Ollama adapter uses the local loopback service. Run Ollama in local-only mode. Selecting OpenAI sends the prompt, decisions and bounded observations to its fixed API endpoint using the configured provider key. Product requests carry no authentication. Journeys limits text, response bytes, history, request counts and time. SIGINT or SIGTERM cancels pending work.

Run reports contain selected product excerpts, paths, normalized answers and assertion values. Raw response bodies, headers, credentials and full transcripts are excluded. Share reports only after reviewing the retained fields. For a release gate, compare reports from trusted jobs with reviewed cases and controlled artifact storage. A case fingerprint identifies test conditions. It does not authenticate a report or prove who produced it.

## Scanner threat model

milieu-cli is a **read-only network scanner** that makes outbound HTTP requests to user-supplied URLs. It does not run a server, accept inbound connections, or store persistent data. Its primary security considerations are:

### SSRF Protection

Since the tool fetches arbitrary URLs, Server-Side Request Forgery is the most relevant attack class. Mitigations in place:

- **DNS validation at every redirect hop.** On the first lookup of a hostname, the scanner checks every returned address. Subsequent probes in the same scan can reuse the validated address set. IP literals are checked directly.
- **Connection pinning** — the socket can connect only to addresses that validation approved (via an undici dispatcher with a fixed `connect.lookup`), so a low-TTL hostname cannot return a public IP to the validator and a private one to the actual connection. This closes the DNS-rebinding TOCTOU that per-hop validation alone leaves open. The original hostname is preserved for the Host header and TLS SNI/certificate checks.
- **Private IP blocking.** The scanner rejects loopback, private, link-local, CGNAT and multicast destinations. IPv4 rules also apply to IPv4-mapped IPv6 addresses and the well-known NAT64 prefix.
- **Manual redirect handling** — redirects are followed explicitly (not by the HTTP client) so SSRF checks cannot be bypassed via 3xx chains; each hop is re-validated and re-pinned
- **Redirect depth limit** — maximum of 5 hops prevents infinite redirect loops

### Resource Limits

- **Response size.** The HTTP client streams responses and applies a default limit of 5 MiB. Some probes use smaller limits. The client retains at most 64 KiB of an HTTP error body.
- **Time.** Each HTTP attempt has a default 10-second timeout, configurable with `--timeout <ms>`. Use `--deadline <ms>` to cap an entire scan, including DNS, queueing, redirects, retries and bridge work.
- **Body analysis.** Each scan bridge runs in a worker with a 60-second wall-clock limit, including its HTTP requests. Journey workers have five seconds per fetched response. Each worker requests V8 limits of 128 MiB for the old generation and 16 MiB for the young generation. A worker refuses to analyze input if its effective V8 heap limit exceeds 160 MiB. If this happens, run the CLI without overrides such as `--max-old-space-size`, including flags in `NODE_OPTIONS`. These settings govern JavaScript heap use. Native allocations, buffers and total process memory have separate costs.
- **Worker messages.** Before handing data to the parent, each worker charges strings and objects against a 64 KiB budget per outbound probe and a 2 MiB budget per bridge result. A probe request over its budget fails as a request that was never sent, and the bridge continues. Serialized evidence passed between bridges is capped at 48 MiB. A bridge that exceeds an analysis limit is recorded as `not_evaluated`.
- **Site-controlled values.** The scanner limits URL length, markup and contract complexity, shared evidence, and the size of inventories stored in reports. A supported document beyond an inspection limit can leave the associated checks unmeasured.
- **Partial scans.** Individually acceptable responses can exceed a bridge's combined resource budget. The bridge and any dependent bridges are marked `not_evaluated`. Completed measurements remain available. Because the score averages measured bridges, it can rise when coverage falls. Use `--require-complete` with any score threshold that controls an automated decision.

### Out of Scope

The following are **not** considered vulnerabilities for this project:

- **Scan results from malicious websites** — milieu-cli reports what it finds; a site returning misleading metadata is expected behavior, not a scanner bug
- **Rate limiting or blocking by target sites.** By default a scan permits up to eight concurrent HTTP requests and 150 attempts, including redirect hops and retries.
- **Local privilege escalation** — milieu-cli runs with the invoking user's permissions and does not require elevated privileges

## Scanner security decisions

- **Response parsing.** Milieu reads text, JSON, bounded YAML and HTML. Parsing HTML does not execute page scripts. Schema reference resolution stays within the inspected document.
- **No secrets or credentials** — scan requests use public, unauthenticated resources
- **No persistent storage** — scan keeps its request cache in memory
- **Runtime dependencies.** The CLI uses `chalk`, `commander` and `ora`. The HTTP client uses `undici` for fetching and connection pinning. `js-yaml` reads YAML documents, and `parse5` parses HTML link evidence.
- **Registry discovery.** When direct OpenAPI discovery is unsuccessful, Milieu can send the scanned hostname to the public APIs.guru registry. Use `--no-registry-lookup` or `registryLookup: false` to keep that lookup disabled.
- **Saved reports.** Raw scan JSON and detailed local comparisons can contain original URLs, response-derived text and internal resource names. The shareable Markdown renderer selects structured evidence and limits output size. Check any origins or resource names before posting publicly.
- **No network listeners** — the tool is purely an outbound client; it never binds to a port
