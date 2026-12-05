import { redactLiteral, budgets, JourneyFault, type Message, type ModelBackend, type ModelIdentity } from "./contracts.js";
import { decisionSchema, parseDecision, readDecisionContent } from "./decision.js";

import { isRecord } from "../utils/record.js";

type ProviderName = "ollama" | "openai";
type Fetch = typeof globalThis.fetch;
type Fields = Record<string, unknown>;

const ollama = "http://127.0.0.1:11434/api";
const openai = "https://api.openai.com/v1/chat/completions";
const record = (value: unknown): Fields => isRecord(value) ? value : {};


/** Redact at the CLI output boundary too, including pre-adapter validation errors. */
export function redactCredential(text: string): string {
  return redactLiteral(text, process.env.OPENAI_API_KEY?.trim());
}

function providerName(name: string): ProviderName {
  if (name !== "ollama" && name !== "openai") throw new JourneyFault("INVALID_PROVIDER");
  return name;
}

function validModel(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9./:_-]{0,255}$/u.test(value);
}

function requireKey(): string {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) throw new JourneyFault("MODEL_AUTH");
  return key;
}

/** Bound every provider response, including the local model inventory. Never emit its body. */
async function requestJson(fetcher: Fetch, url: string, signal: AbortSignal | undefined, payload?: object, key?: string): Promise<Fields> {
  const timeout = AbortSignal.timeout(budgets.modelMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    deadline.throwIfAborted();
    const response = await fetcher(url, {
      method: payload ? "POST" : "GET", credentials: "omit", redirect: "manual", signal: deadline,
      headers: { ...(payload && { "Content-Type": "application/json" }), ...(key && { Authorization: `Bearer ${key}` }) },
      ...(payload && { body: JSON.stringify(payload) }),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      const status = response.status;
      if (status === 401 || status === 403) throw new JourneyFault("MODEL_AUTH");
      if (status === 429) throw new JourneyFault("MODEL_RATE_LIMIT");
      if (status >= 300 && status < 400) throw new JourneyFault("MODEL_REDIRECT");
      throw new JourneyFault("MODEL_UNAVAILABLE");
    }
    if (!response.body) throw new JourneyFault("MODEL_PROTOCOL");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    const cancel = () => { void reader.cancel().catch(() => {}); };
    deadline.addEventListener("abort", cancel, { once: true });
    try {
      while (true) {
        deadline.throwIfAborted();
        const { done, value } = await reader.read();
        deadline.throwIfAborted();
        if (done) break;
        size += value.length;
        if (size > budgets.responseBytes) throw new JourneyFault("MODEL_RESPONSE_LIMIT");
        chunks.push(value);
      }
    } finally {
      deadline.removeEventListener("abort", cancel);
      cancel();
    }
    try { return record(JSON.parse(Buffer.concat(chunks, size).toString("utf8"))); }
    catch { throw new JourneyFault("MODEL_PROTOCOL"); }
  } catch (error) {
    if (deadline.aborted) throw new JourneyFault(deadline.reason?.name === "TimeoutError" ? "MODEL_TIMEOUT" : "CANCELLED");
    if (error instanceof JourneyFault) throw error;
    throw new JourneyFault("MODEL_UNAVAILABLE");
  }
}

async function inventory(fetcher: Fetch, signal?: AbortSignal) {
  const { models } = await requestJson(fetcher, ollama + "/tags", signal);
  if (!Array.isArray(models)) throw new JourneyFault("MODEL_PROTOCOL");
  return models.map(record);
}

function installed(models: Fields[], requested: string) {
  const match = models.find(entry => entry.name === requested || entry.name === requested + ":latest");
  if (!match || !validModel(match.name) || typeof match.digest !== "string" ||
      !/^(?:sha256:)?[a-f\d]{64}$/iu.test(match.digest)) throw new JourneyFault("MODEL_NOT_INSTALLED");
  if (match.remote_model || match.remote_host || /[:-]cloud$/iu.test(match.name)) {
    throw new JourneyFault("MODEL_NOT_LOCAL");
  }
  return { name: match.name, digest: match.digest };
}

export async function createProvider(
  provider: string, requested: string, signal?: AbortSignal, fetcher: Fetch = globalThis.fetch,
): Promise<ModelBackend> {
  const name = providerName(provider);
  if (!validModel(requested) || redactCredential(requested) !== requested) throw new JourneyFault("INVALID_MODEL");
  const identity: ModelIdentity = { provider: name, requested, resolved: [], digest: null };
  if (name === "ollama") {
    const selected = installed(await inventory(fetcher, signal), requested);
    identity.resolved.push(selected.name);
    identity.digest = selected.digest;
    // Allow roughly two UTF-8 bytes per token, plus space for the decision.
    const contextTokens = Math.ceil(budgets.historyBytes / 2) + budgets.outputTokens;
    const settings = { contextTokens, temperature: 0, seed: 0 };
    identity.settings = settings;
    return {
      identity, credentialForRedaction: () => process.env.OPENAI_API_KEY?.trim(),
      async decide(messages, turnSignal) {
        const response = await requestJson(fetcher, ollama + "/chat", turnSignal, {
          model: selected.name, messages, stream: false, format: decisionSchema,
          options: { num_predict: budgets.outputTokens, num_ctx: contextTokens, temperature: settings.temperature, seed: settings.seed },
        });
        if (response.done_reason === "length") throw new JourneyFault("MODEL_TRUNCATED");
        if (response.done !== true) throw new JourneyFault("MODEL_PROTOCOL");
        return readDecisionContent(record(response.message).content);
      },
      async finalize(endSignal) {
        const current = installed(await inventory(fetcher, endSignal), requested);
        if (current.digest !== selected.digest || current.name !== selected.name) throw new JourneyFault("MODEL_CHANGED");
      },
    };
  }
  const key = requireKey();
  // These non-reasoning snapshot families support temperature sampling.
  if (/^gpt-4(?:o|\.1)(?:-|$)/u.test(requested)) identity.settings = { temperature: 0 };
  let missingIdentity = false;
  return {
    identity, credentialForRedaction: () => key,
    async decide(messages, turnSignal) {
      const response = await requestJson(fetcher, openai, turnSignal, {
        model: requested, messages, store: false, max_completion_tokens: budgets.outputTokens,
        ...identity.settings,
        response_format: { type: "json_schema", json_schema: { name: "journey_decision", strict: true, schema: decisionSchema } },
      }, key);
      // Missing identity on any completed call makes the run incomparable.
      if (!validModel(response.model) || redactLiteral(response.model, key) !== response.model) {
        missingIdentity = true;
        identity.resolved.length = 0;
      } else if (!missingIdentity && !identity.resolved.includes(response.model)) {
        identity.resolved.push(response.model);
      }
      const choice = record(Array.isArray(response.choices) ? response.choices[0] : null);
      const message = record(choice.message);
      if (message.refusal || choice.finish_reason === "content_filter") throw new JourneyFault("MODEL_REFUSAL");
      if (choice.finish_reason === "length") throw new JourneyFault("MODEL_TRUNCATED");
      if (choice.finish_reason !== "stop") throw new JourneyFault("MODEL_PROTOCOL");
      return readDecisionContent(message.content);
    },
  };
}

const setup = {
  ollama: "Run Ollama locally with OLLAMA_NO_CLOUD=1, install a model and pass its inventory name to --model.",
  openai: "Set OPENAI_API_KEY and select a snapshot model with structured outputs using --model.",
};

const probeMessages: Message[] = [{ role: "user", content:
  'Return a finish decision. Set disposition to "answer", answer to "ready", linkId and path to null, and evidenceIds to an empty array.' }];

export async function doctor(
  options: { provider?: string; model?: string; probe?: boolean }, signal?: AbortSignal, fetcher: Fetch = globalThis.fetch,
) {
  const envelope = { schemaVersion: 1 as const, kind: "journey_doctor" as const };
  if (!options.provider) {
    if (options.model !== undefined || options.probe) throw new JourneyFault("PROVIDER_REQUIRED");
    return { ...envelope, setup, probed: false };
  }
  const provider = providerName(options.provider);
  if (options.model === undefined) {
    if (options.probe) throw new JourneyFault("MODEL_REQUIRED");
    if (provider === "openai") requireKey();
    const installedModels = provider === "ollama" ? (await inventory(fetcher, signal)).length : undefined;
    return { ...envelope, provider, installedModels, setup: setup[provider], probed: false };
  }
  const backend = await createProvider(provider, options.model, signal, fetcher);
  if (options.probe) {
    const decision = parseDecision(await backend.decide(probeMessages, signal ?? AbortSignal.timeout(budgets.modelMs)));
    if (typeof decision === "string" || decision.action !== "finish" || decision.disposition !== "answer" ||
        decision.answer !== "ready" || decision.evidenceIds.length) throw new JourneyFault("PROBE_FAILED");
  }
  return { ...envelope, provider, model: backend.identity, setup: setup[provider], probed: !!options.probe };
}
