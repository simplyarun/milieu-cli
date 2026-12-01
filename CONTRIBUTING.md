# Contributing scanner calibration cases

Submit one disputed observation per pull request. Name the capability, stage and expected check ID. Include a first-party source, a pinned record or snapshot, the review date, and the evidence that would change the finding. Document any domain alias or stage mapping before joining records.

Add one minimal, original synthetic example to the [labeled corpus](scripts/calibration/corpus.ts). Use reserved example domains and remove credentials, personal data and private hostnames. Explain whether the checked response proves the claim, rules it out at that location, or leaves it unknown. A historical aggregate row alone cannot reproduce a response trace.

Run the [offline calibration commands](docs/scanner-calibration.md#reproduce-the-measurements) against the previous and candidate packages. Include the decisive check evidence, before/after grades and new denominators in the PR. Where you adapt an upstream record or text, identify the adaptation and credit its author, pinned source and license. The [calibration notes](docs/scanner-calibration.md#sources-and-attribution) document the provenance of the current fixtures.
