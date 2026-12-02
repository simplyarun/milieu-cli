# Scanner calibration and contributions

These 17 original synthetic responses exercise three specific claims. A **positive** requires evidence for the named capability. A **negative** means the completed observation does not establish it at the checked location. **Unknown** covers unavailable evidence, incomplete representations and external metadata that Milieu did not inspect. The labels describe these fixtures. They cannot estimate accuracy across public products.

## Reproduce the measurements

From the source checkout, build the scanner and run the replay. The harness calls the selected package's public `scan` export with its default scan limits, patches DNS and HTTP in its own process, and returns a synthetic 404 for every unlisted response. Each JSON row includes the case ID, expected label, observed label, check evidence, bridge score and overall score. The totals include the full three-by-three matrix for each capability.

```sh
npm ci --engine-strict
npm run build
node --permission --allow-worker --allow-fs-read="*" scripts/calibration/run.ts . > candidate.json
./node_modules/.bin/vitest run src/core/__tests__/scanner-calibration.test.ts src/journey/__tests__/onboarding.test.ts
```

Use the **same replay** against the installed, reviewed RC4 package by changing the final `.` to its package root (the directory containing `dist/index.js`). For the published numbers, all 320 installed RC4 files matched the reviewed RC4 tarball, SHA-256 `76564f3b35359002d56aafc047b952608180b04295043d33fe2136258229e9d4`. Network access was disabled under Node 25.8.1. The case bodies, review date, first-party references and expected check IDs live in the [labeled corpus](../scripts/calibration/corpus.ts).

## What changed between RC4 and RC5

Each entry below is **RC4 → RC5** on the same rows. A miss is a known positive explicitly graded negative. An unmeasured result is any predicted unknown, including unknowns on known labels. An unsupported conclusion on a truth-unknown row is listed separately. These definitions keep the known-negative denominator for false positives explicit.

| Capability | Labeled rows (+ / − / unknown) | True positives | False positives | Misses | Unmeasured outcomes | Positive or negative claim on unknown |
| --- | --- | --- | --- | --- | --- | --- |
| MCP declaration | 6 (1 / 4 / 1) | 1 → 1 of 1 | 2 → 0 of 4 | 0 → 0 of 1 | 0 → 1 of 6 | 1 → 0 of 1 |
| Verified developer docs page | 5 (1 / 3 / 1) | 1 → 1 of 1 | 2 → 0 of 3 | 0 → 0 of 1 | 0 → 1 of 5 | 1 → 0 of 1 |
| Bound OAuth registration advertisement | 6 (1 / 3 / 2) | 0 → 1 of 1 | 0 → 0 of 3 | 0 → 0 of 1 | 6 → 2 of 6 | 0 → 0 of 2 |

The MCP label asks whether the checked location publishes a populated declaration. RC4's full pass implied that finding. RC5 records `declaration` explicitly. A partial-grade editorial mention in RC4 earns no true positive in this measure. For docs, RC4 counted a successful response in its inventory as a docs page. RC5 records verified page identities separately from published links, fetches and coverage. For OAuth, RC4 never inspected the metadata chain. RC5 reports an advertised registration endpoint only after checking the bound resource and issuer. Its two unknowns are an external issuer and unavailable metadata.

| Fixture condition | Check grade, RC4 → RC5 | Scored bridge points, RC4 → RC5 | Overall points, RC4 → RC5 |
| --- | --- | --- | --- |
| Populated MCP tools | pass → pass | Standards 6 → 6 | 27 → 27 |
| String in tools or empty server map (each) | pass → fail | Standards 6 → 0 | 27 → 25 |
| Editorial MCP reference | partial → fail | Standards 3 → 0 | 26 → 25 |
| Missing MCP declaration | fail → fail | Standards 0 → 0 | 25 → 25 |
| MCP probe timed out | fail → error | Standards 0 → 0 | 25 → 25 |
| Complete docs page, homepage redirect or sign-in interstitial (each) | pass → pass | Separation unscored | 25 → 25 |
| No docs link and all candidate pages 404 | fail → fail | Separation unscored | 25 → 25 |
| Published docs route returned a partial representation | pass → pass | Separation unscored | 33 → 33 |
| Six OAuth conditions | partial → partial | Context 31 → 31 | 51 → 51 |

The two rejected docs representations and one partial representation retain the homepage's actual published link. That link explains the aggregate check's pass. The `verifiedUrls` list answers the narrower page-verification question. The incomplete case has its own overall score because an unread representation can change which independent bridges were measurable. For the OAuth fixtures, the harness also records every attempted metadata request and checks that the external issuer, registration, token and device endpoints receive none.

## Credential-stage evidence

The onboarding examples ask three separate questions of original synthetic pages. Use the `docs.passage` assertion at the stage shown in each case. The five scripted Journey examples exercise three positives and two negatives. The negative cases remove the passage from a complete account-claim page and use a genuine production citation for an account-claim question. The positive denominator is three stage-specific documentation claims. Credential issuance and elapsed signup time are outside those observations. [Test credential](examples/onboarding/test-credential.json) · [Account claim](examples/onboarding/account-claim.json) · [Production activation](examples/onboarding/production-activation.json) · [Walkthrough assertions](../src/journey/__tests__/onboarding.test.ts)

## Sources and attribution

See the [contribution guide](../CONTRIBUTING.md) to submit one disputed observation with reproduction evidence.

The documentation-redirect counterexample draws on the pinned AgentsReady correction. The staged credential examples draw on its distinction between a sandbox credential and a persistent account. Credit for those patterns belongs to **AgentsReady, agentsready.dev**. All HTTP bodies and product names in this fixture set were written for Milieu. The upstream stage distinctions and failure pattern informed the fixtures. For stage provenance, the pinned Stripe record lists the vendor's sandbox CLI guide, CLI login guide, and key guide as first-party sources. The snapshot's data and deep dives use CC BY 4.0. Upstream scanner code has a separate MIT notice that must accompany any reused substantial portion. [Pinned dataset](https://github.com/itspsneha/agentsready-data/tree/84da9f86cb22c33215ea5dd1c38b0ddbe5d3543d) · [37-row correction](https://github.com/itspsneha/agentsready-data/commit/1d15dbbf009a839406a3a7b1ae6d39218c25dc09) · [Pinned stage record and first-party sources](https://github.com/itspsneha/agentsready-data/blob/84da9f86cb22c33215ea5dd1c38b0ddbe5d3543d/deepdives/companies/stripe-com.json) · [Upstream contribution rules](https://github.com/itspsneha/agentsready-data/blob/84da9f86cb22c33215ea5dd1c38b0ddbe5d3543d/CONTRIBUTING.md) · [Upstream licenses](https://github.com/itspsneha/agentsready-data/blob/84da9f86cb22c33215ea5dd1c38b0ddbe5d3543d/LICENSE) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)
