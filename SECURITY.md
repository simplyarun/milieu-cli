# Security Policy

## Supported Versions

Only the latest published version receives security patches. Given the project's pre-1.0 stage, fixes ship as new releases rather than backports.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Report vulnerabilities by emailing **regents_lotus9w@icloud.com** with:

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

The Ollama adapter uses the local loopback service. Run Ollama in local-only mode. Selecting OpenAI sends the prompt, decisions and bounded observations to its fixed API endpoint using the configured provider key. Product requests carry no authentication. Journeys limits text, response bytes, history, request counts and time. SIGINT cancels pending work.

Run reports contain selected product excerpts, paths, normalized answers and assertion values. Raw response bodies, headers, credentials and full transcripts are excluded. Share reports only after reviewing the retained fields. For a release gate, compare reports from trusted jobs with reviewed cases and controlled artifact storage. A case fingerprint identifies test conditions. It does not authenticate a report or prove who produced it.

## Scanner threat model

milieu-cli is a **read-only network scanner** that makes outbound HTTP requests to user-supplied URLs. It does not run a server, accept inbound connections, or store persistent data. Its primary security considerations are:

### SSRF Protection

Since the tool fetches arbitrary URLs, Server-Side Request Forgery is the most relevant attack class. Mitigations in place:

- **DNS validation at every redirect hop.** On the first lookup of a hostname, the scanner checks every returned address. Subsequent probes in the same scan can reuse the validated address. IP literals are checked directly.
- **Connection pinning** — the socket is pinned to the exact IP that validation approved (via an undici dispatcher with a fixed `connect.lookup`), so a low-TTL hostname cannot return a public IP to the validator and a private one to the actual connection. This closes the DNS-rebinding TOCTOU that per-hop validation alone leaves open. The original hostname is preserved for the Host header and TLS SNI/certificate checks.
- **Private IP blocking.** The scanner rejects loopback, private, link-local, CGNAT and multicast destinations. IPv4 rules also apply to IPv4-mapped IPv6 addresses and the well-known NAT64 prefix.
- **Manual redirect handling** — redirects are followed explicitly (not by the HTTP client) so SSRF checks cannot be bypassed via 3xx chains; each hop is re-validated and re-pinned
- **Redirect depth limit** — maximum of 5 hops prevents infinite redirect loops

### Resource Limits

- **Response body cap** — 5 MB maximum, enforced via streaming with early cancellation
- **Request timeout** — 10-second per-request timeout with body-read hard deadline

### Out of Scope

The following are **not** considered vulnerabilities for this project:

- **Scan results from malicious websites** — milieu-cli reports what it finds; a site returning misleading metadata is expected behavior, not a scanner bug
- **Rate limiting or blocking by target sites.** By default a scan permits up to eight concurrent HTTP requests and 150 attempts, including redirect hops and retries.
- **Local privilege escalation** — milieu-cli runs with the invoking user's permissions and does not require elevated privileges
- **Denial of service against the scanner itself** — e.g., a target returning an extremely slow response. Timeouts mitigate this, but targeted resource exhaustion of the scanning process is out of scope

## Scanner security decisions

- **Response parsing.** Milieu reads text, JSON, bounded YAML and HTML. Parsing HTML does not execute page scripts. Schema reference resolution stays within the inspected document.
- **No secrets or credentials** — scan requests use public, unauthenticated resources
- **No persistent storage** — scan keeps its request cache in memory
- **Runtime dependencies.** The CLI uses `chalk`, `commander` and `ora`. The HTTP client uses `undici` for fetching and connection pinning. `js-yaml` reads YAML documents, and `parse5` parses HTML link evidence.
- **Registry discovery.** When direct OpenAPI discovery is unsuccessful, Milieu can send the scanned hostname to the public APIs.guru registry.
- **Saved reports.** Raw scan JSON and detailed local comparisons can contain original URLs, response-derived text and internal resource names. The shareable Markdown renderer selects structured evidence and limits output size. Check any origins or resource names before posting publicly.
- **No network listeners** — the tool is purely an outbound client; it never binds to a port
