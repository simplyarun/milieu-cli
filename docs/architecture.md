# Milieu architecture review

Reviewed against `800a7cc` (0.5.1). The scanner answers five questions about one origin. Two bridges collect reusable evidence. Three interpret it. This distinction determines which failures stop the scan.

## Execution

| Stage | Produces | If it cannot complete |
| --- | --- | --- |
| Reachability | Homepage and robots evidence | An abort preserves the checks and stops downstream work. An abort or analysis limit leaves the scan incomplete and unscored. Unexpected worker failure fails the scan. |
| Standards | Contract text, discovery results and metadata | Keep Reachability and skip the three consumers. |
| Separation | Unscored integration inventory | Schema and Context can still run. |
| Schema and Context | Independent assessments in parallel | Keep the sibling's result when either fails. |

[Scan orchestration](../src/core/scan.ts) returns the ordered tuple on each path. The public API owns cancellation, timing and report assembly. The CLI owns output, progress display and exit policy. Keep those boundaries so a library caller can inspect an unsuccessful assessment without parsing terminal text.

[Bridge sessions](../src/core/bridge-session.ts) keep outbound requests in the parent. Workers share one scan budget and receive serialized evidence. Only the last two workers parse the saved contract text. Keep the worker boundaries, request accounting and output limits together when evaluating a performance change. Running all three consumers at once would increase peak memory and change competition for the request budget.

## Findings addressed

- The original pipeline initialized four placeholders, rewrote tuple positions, then patched skip reasons. Explicit returns now show the prerequisite and the affected consumers together. All bridge results use the same ID and name definitions.
- [OpenAPI discovery](../src/bridges/standards/openapi.ts) mixed endpoint selection with parsing in 837 lines. The [document reader](../src/bridges/standards/openapi-document.ts) now accepts text and a YAML hint. It distinguishes a miss, a recognizable document beyond limits, and a readable document. Discovery still owns URL provenance, candidate order, fallback and report fields.
- Context and Separation depended on Standards internals. [Shared evidence rules](../src/bridges/evidence.ts) and [bounded JSON reading](../src/utils/bounded-json.ts) now have independent homes. Schema and Context agree on unread contracts. An absent spec scores zero in Schema, while an unread one leaves Schema unscored. Collapsing these cases would change the overall score.
- Schema previously joined separate ID, label and reason lists. Each missing-contract result now comes from one row. Scoring weights, thresholds and check IDs stay with the existing checks.

## Recommended next changes

1. **Explain CI failures in JSON.** The report's `incomplete` flag records unavailable scores and denied requests. The CLI's `--require-complete` also rejects skipped bridges and errored checks. Expose a pure function returning reason codes with bridge and check IDs, then use it in the CLI. Preserve the existing flag and exit codes. Test an exhausted budget, a worker limit, a policy skip and an ordinary measured failure separately.
2. **Expand offline calibration.** The 17 labeled cases cover MCP, docs and OAuth. Add paired OpenAPI responses for absent, protected, truncated and readable documents. Assert discovery status, Schema score or null, Context evidence and diff classification. Compare the same fixtures across packed versions before changing scoring.
3. **Keep comparison rules independently testable.** The [diff module](../src/core/diff.ts) already dispatches through an evidence comparator map. Move route and document comparisons behind that interface as they evolve. Keep version checks, origin mapping, finding order and byte limits in one place. Require identical JSON and Markdown on saved report pairs, including historical reports.
4. **Measure before tuning.** Record request counts, peak memory and elapsed time for small, large and budget-limited offline fixtures. Use deterministic request counts as regression checks. Treat timing as diagnostic until variance is known.

The review leaves the public export surface, CLI flags, dependencies, report version and network policy unchanged.
