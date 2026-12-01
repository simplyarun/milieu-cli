# Milieu Journeys

A saved Journey run links each assertion to the document or API response the actor saw. An API run also records a separate direct request that checks the endpoint and payload. The actor and the control can reach different verdicts.

## Inspect one attempt offline

Run the demo with the installed candidate and save its output. The demo contains several runs. Extract the one whose API returned HTTP 200 without the expected array.

```sh
node -e "const fs=require('node:fs'),cp=require('node:child_process');fs.writeFileSync('demo.json',cp.execFileSync(process.execPath,['node_modules/milieu-cli/dist/cli/index.js','journey','demo','--json']))"
node -e "const fs=require('node:fs');const d=JSON.parse(fs.readFileSync('demo.json','utf8').replace(/^\uFEFF/,''));const r=d.runs.find(r=>r.caseKind==='api_read'&&r.target.name==='broken');fs.writeFileSync('broken.json',JSON.stringify(r))"
npx --no-install milieu journey inspect broken.json --verbose
```

The `items-array` assertion shows the expected array, the missing observed value and the API event that supplied that evidence. The direct control shows its own evidence. In the `docs-missing` run, `api.docs_excerpt` fails and the control passes. A model that exhausts its one correction records `INVALID_DECISION`; inspect its final error event for the recorded reason. An inconclusive outcome means the available observations could not settle the assertion.

`inspect --json` emits the validated single run. Inspection also works with archived v1 reports and interrupted runs. Denominators include planned attempts, and the report identifies any that never started.

## Author a case

```sh
./node_modules/.bin/milieu journey init catalog.json --kind api_read
./node_modules/.bin/milieu journey validate catalog.json --json
./node_modules/.bin/milieu journey doctor
```

Open `catalog.json`. Set the task in `prompt`, the first page in `startPath`, the permitted docs prefixes and API paths in `scope`, and each release’s origins and IDs in `targets`. Replace the example domains with approved public fixture origins before live execution. Choose an expected 2xx status and named JSON Pointer checks in `expect.assertions`. For a grounded case, use `--kind grounded_answer` and specify the expected disposition, source page, passage and answer when applicable. For an API case, pair `requiredDocsPath` with `requiredDocsExcerpt` to check the instruction the actor could read before the cited GET. Include the complete endpoint path in that excerpt. Cases with this requirement produce v2 reports. Re-run validation after edits. If `init` reports an existing file, edit it or choose another filename.

## Run with a model

Use `doctor` to check setup. For **Ollama**, start the server with local-only mode enabled (`OLLAMA_NO_CLOUD=1`), install the model you want to evaluate, and use its exact name from `ollama list`. The adapter checks the loopback inventory and records the digest. For **OpenAI**, set `OPENAI_API_KEY` in the invoking environment and select a Chat Completions snapshot supporting strict structured outputs. The provider receives the task, bounded page text, API observations and decision history. Requests set `store: false`. Use reviewed synthetic product data and follow the provider’s data controls. See [Ollama setup](https://docs.ollama.com/quickstart), [Ollama local-only configuration](https://docs.ollama.com/faq), and [OpenAI data controls](https://developers.openai.com/api/docs/guides/your-data).

```sh
./node_modules/.bin/milieu journey doctor --provider ollama --model "$MODEL" --probe
./node_modules/.bin/milieu journey run catalog.json --target baseline --provider ollama --model "$MODEL" --repeat 5 --json > baseline.json
./node_modules/.bin/milieu journey run catalog.json --target candidate --provider ollama --model "$MODEL" --repeat 5 --json > candidate.json
./node_modules/.bin/milieu journey compare baseline.json candidate.json --gate
```

Use `--provider openai` with the selected snapshot for hosted inference. `--probe` makes a synthetic model call and may incur charges. Each attempt starts fresh. API cases also issue one direct control per run. Reports contain paths, bounded values and excerpts that can include product data. Review them before sharing. An invalid model decision records a bounded reason in the event trace. The runner gives the model one opportunity to correct it. The local demo uses a scripted model. Consult the release qualification record for tested model identities.

## Compare and gate

Comparison reads two saved run reports offline. A mixed v1/v2 pair is ineligible. Two failing matched controls report no new regression. Match case semantics (including starting help), fixture ID, execution mode, runner version, policy, budgets and stable provider/model identity. Target name, release ID and origin may differ. Compare trusted artifacts from the same test conditions. A change in actor pass counts is an observation about attempts. The CI gate uses the matched direct API controls.

| Exit | Journey result |
| --- | --- |
| 0 | Demo matched its expectations, setup or validation succeeded, a run had a conclusive actor or control, or an eligible comparison completed. |
| 1 | A gated, matched API control changed from pass to fail. |
| 2 | Invalid input/setup, entirely inconclusive run, incompatible reports, or a gate lacking conclusive API controls. |
| 130 | Interrupted. An initialized run includes its partial trace, interrupted attempt and unstarted count. |

In a GitHub Actions job that already has reviewed baseline and candidate reports, lock the CLI tarball with its integrity in your project's `package-lock.json`, then run the installed binary. This example pins the workflow actions and runtime. An invalid comparison stops the job as a setup or evidence error.

```yaml
steps:
  - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803
    with:
      persist-credentials: false
  - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38
    with:
      node-version: '22.19.0'
  - run: npm ci --engine-strict
  - run: ./node_modules/.bin/milieu journey compare baseline.json candidate.json --gate
```

For the static fixture generator, provider setup and full release qualification procedure, see the [maintainer guide](journey-qualification.md).

## Ask one credential question at a time

Cairn Ledger is a fictional product. Its sample workspace, persistent account and production activation have separate requirements. Each file asks about one stage and requires a citation from that stage’s page.

| Stage | Exact answer | Case and source |
| --- | --- | --- |
| First test credential | Shared demo token | [Case](examples/onboarding/test-credential.json) and [sandbox page](examples/onboarding/pages/test-credential.html) |
| Persistent account claim | Workspace owner | [Case](examples/onboarding/account-claim.json) and [claim page](examples/onboarding/pages/account-claim.html) |
| Production activation | Identity review | [Case](examples/onboarding/production-activation.json) and [production page](examples/onboarding/pages/production-activation.html) |

Try `npx --no-install milieu journey validate node_modules/milieu-cli/docs/examples/onboarding/account-claim.json` after installation. In the scripted verification, an actor citing the complete claim page passes with “Workspace owner.” Removing the claim sentence makes the passage assertion fail. Citing the production page leaves the required claim-page citation missing. These cases measure what the documentation says. Credential issuance, time to onboard and account activation require separate observations.
