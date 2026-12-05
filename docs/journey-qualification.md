# Qualifying a Journey release candidate

The commands below use maintainer scripts available in the source repository. Run them from a reviewed checkout with its lockfile and the candidate tarball. The scripted demo runs offline. Live qualification requires two public HTTPS sites and two separately configured providers. Deployment, model downloads, paid API use and publication each require the operator's decision.

## Prepare the two product sites

Choose two static-site origins you control. The generator creates the HTML, JSON and matching case files locally. A new output directory prevents overwriting a prior run.

```sh
node scripts/journey-fixtures.ts fixtures https://working.example.com https://broken.example.com
```

Substitute the assigned public origins. Review the generated files. Once deployment is approved, serve the contents of `fixtures/working/` and `fixtures/broken/` at the roots of their respective sites. Preserve the filenames and paths. Serve HTML as `text/html` and JSON as `application/json`. Disable clean-URL redirects on these paths. Both quickstarts must visibly contain `GET /v1/items.json`. Both `/v1/items.json` files should return 200. In the broken site that file omits `items`, and `/docs/plans.html` omits the supporting passage. The two case JSON files stay on the operator's machine.

## Choose the provider identities

For **Ollama**, install a local model that supports JSON-schema structured output, for example the design's candidate `qwen3:4b`. This is a qualification input. Model support is established by passing the runs below. Download the selected model once with `ollama pull qwen3:4b`. On a machine with the Ollama app, configure the **server** environment to use `OLLAMA_NO_CLOUD=1` and restart it. For a CLI-managed server use `OLLAMA_NO_CLOUD=1 ollama serve`. Record the installed name from `ollama list`. The runner records its digest before execution and checks it again at the end. See [Ollama local-only mode](https://docs.ollama.com/faq#how-do-i-disable-ollamas-cloud-features).

For **OpenAI**, choose a dated Chat Completions model snapshot with strict JSON-schema support available to the authorized project. Put the project key in the invoking environment as `OPENAI_API_KEY`, or use a protected CI environment secret. Select a spending limit suitable for the qualification. The CLI issues at most 12 calls per attempt and four cases of five attempts per provider. The CLI records the model identifiers returned by the service. See [structured outputs and compatible models](https://developers.openai.com/api/docs/guides/structured-outputs).

## Run the actual installed candidate

In a fresh consumer project install the exact tarball. Set `CONSUMER` to its absolute path. Set `MODEL` and `PROVIDER` for each backend. The reserved example domains must already have been replaced with the approved origins.

```sh
"$CONSUMER/node_modules/.bin/milieu" journey validate fixtures/grounded_answer.json
"$CONSUMER/node_modules/.bin/milieu" journey validate fixtures/api_read.json
"$CONSUMER/node_modules/.bin/milieu" journey doctor --provider "$PROVIDER" --model "$MODEL" --probe
node scripts/qualify-journeys.ts "$CONSUMER/node_modules/milieu-cli/dist/cli/index.js" fixtures "results-$PROVIDER" "$PROVIDER" "$MODEL"
```

Each backend needs four runs and 20 fresh attempts. Each working case needs at least four passes. Each broken case needs zero passes and at least four failures linked to the intended missing passage or missing `/items` at HTTP 200. Every direct API control must give the intended verdict. Identify the failed assertions and event IDs, count inconclusive reasons, and record model/digest, runtime and durations in the qualification record. The script saves the versioned reports and `summary.json`. Review bounded excerpts before sharing.

The manual `Live Journey qualification` workflow runs only on the trusted default branch. Protect the `journey-qualification` GitHub environment with maintainer review. Set `JOURNEY_WORKING_ORIGIN`, `JOURNEY_BROKEN_ORIGIN`, `JOURNEY_OLLAMA_MODEL`, `JOURNEY_OPENAI_MODEL`, and the OpenAI secret there. Use a dedicated, ephemeral self-hosted runner labeled `journey-ollama` with local-only inference already configured. Dispatch once for each provider. Review the retained reports for the approved synthetic sites. Contribution CI needs no provider credentials.

## Package and platform evidence

```sh
npm ci --engine-strict
npm run typecheck
npm test
candidate=$(npm pack --ignore-scripts --silent)
node scripts/smoke-journey-package.ts "$candidate"
```

CI tests the same commit on four Ubuntu Node versions and on macOS and Windows. It packs one immutable artifact for the three native installation jobs. Each runs scan help, a blocked loopback scan and the offline demo through both binary names, inspects saved reports, initializes and validates a case, checks the failing control gate, and resolves the packaged README guide links. A successful job records the SHA-256 of the tarball it installed. The publish job verifies its download against the digest returned by qualification. Use the completed jobs for the candidate commit as platform evidence.
