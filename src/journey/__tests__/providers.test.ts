import { afterEach, describe, expect, it, vi } from "vitest";
import { createProvider, doctor, redactCredential } from "../providers.js";
import { decisionSchema, parseDecision } from "../decision.js";

const signal = new AbortController().signal;
const canary = "synthetic-fixture-secret";
const decision = { action: "finish", disposition: "answer", answer: "ready", linkId: null, path: null, evidenceIds: [] };
const completion = (model: unknown = "snapshot-1", message = { content: JSON.stringify(decision) }, reason = "stop") =>
  Response.json({ model, choices: [{ finish_reason: reason, message }] });
const tags = (digest = "1".repeat(64)) => Response.json({ models: [{ name: "tiny:latest", digest }] });

afterEach(() => { vi.unstubAllEnvs(); });

describe("provider setup and isolated wire requests", () => {
  it("checks operator configuration without provider usage until a probe", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const fetcher = vi.fn<typeof fetch>();
    expect(await doctor({}, signal, fetcher)).toHaveProperty("setup.ollama");
    await expect(doctor({ provider: "openai" }, signal, fetcher)).rejects.toMatchObject({ code: "MODEL_AUTH" });
    await expect(doctor({ probe: true }, signal, fetcher)).rejects.toMatchObject({ code: "PROVIDER_REQUIRED" });
    expect(fetcher).not.toHaveBeenCalled();
    vi.stubEnv("OPENAI_API_KEY", canary);
    expect(await doctor({ provider: "openai", model: "snapshot" }, signal, fetcher)).toHaveProperty("probed", false);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("probes the fixed hosted endpoint once using strict schema and reports only identity", async () => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    vi.stubEnv("OPENAI_BASE_URL", "https://fixture.invalid/");
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(completion());
    const out = await doctor({ provider: "openai", model: "snapshot", probe: true }, signal, fetcher);
    const [url, req] = fetcher.mock.calls[0];
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(req).toMatchObject({ method: "POST", redirect: "manual", headers: { Authorization: "Bearer " + canary } });
    expect(JSON.parse(String(req?.body))).toMatchObject({
      store: false, max_completion_tokens: 1024, model: "snapshot",
      response_format: { type: "json_schema", json_schema: { strict: true, schema: decisionSchema } },
    });
    expect(req?.body).not.toContain(canary);
    expect(JSON.stringify(out)).not.toContain(canary);
    expect(out).toMatchObject({ probed: true, model: { resolved: ["snapshot-1"] } });
    expect(redactCredential("key " + canary)).toBe("key [REDACTED]");
  });
  it("requires a locally installed model and detects changed digests", async () => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    vi.stubEnv("OLLAMA_HOST", "https://fixture.invalid");
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(tags())
      .mockResolvedValueOnce(Response.json({ done: true, message: { content: JSON.stringify(decision) } }))
      .mockResolvedValueOnce(tags("2".repeat(64)));
    const backend = await createProvider("ollama", "tiny", signal, fetcher);
    expect(backend.identity.digest).toBe("1".repeat(64));
    expect(await backend.decide([], signal)).toEqual(decision);
    await expect(backend.finalize!(signal)).rejects.toMatchObject({ code: "MODEL_CHANGED" });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
      "http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/chat", "http://127.0.0.1:11434/api/tags",
    ]);
    expect(JSON.stringify(fetcher.mock.calls)).not.toContain(canary);
    expect(JSON.parse(fetcher.mock.calls[1][1]?.body as string)).toMatchObject({
      stream: false, format: decisionSchema, model: "tiny:latest", options: { num_predict: 1024, num_ctx: 33792, temperature: 0, seed: 0 },
    });
    fetcher.mockResolvedValueOnce(tags());
    await expect(createProvider("ollama", "absent", signal, fetcher)).rejects.toMatchObject({ code: "MODEL_NOT_INSTALLED" });
  });
  it("records changing resolved identities, clearing identity when any call lacks one", async () => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(completion("one")).mockResolvedValueOnce(completion("two"))
      .mockResolvedValueOnce(completion(null)).mockResolvedValueOnce(completion("one"));
    const backend = await createProvider("openai", "requested", signal, fetcher);
    await backend.decide([], signal);
    await backend.decide([], signal);
    expect(backend.identity.resolved).toEqual(["one", "two"]);
    await backend.decide([], signal);
    await backend.decide([], signal);
    expect(backend.identity.resolved).toEqual([]);
  });
  it("refuses a cloud-tagged or explicitly remote inventory entry before sending a prompt", async () => {
    for (const details of [{name:"fixture:cloud"}, {name:"fixture:latest",remote_model:"hosted"}]) {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
        models:[{...details,digest:"a".repeat(64)}],
      }));
      await expect(createProvider("ollama", details.name, signal, fetcher)).rejects.toMatchObject({code:"MODEL_NOT_LOCAL"});
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });
  it.each([
    [401, "MODEL_AUTH"], [403, "MODEL_AUTH"], [429, "MODEL_RATE_LIMIT"], [307, "MODEL_REDIRECT"], [500, "MODEL_UNAVAILABLE"],
  ])("maps HTTP %i without emitting or retrying the response", async (status, code) => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("private diagnostic " + canary, {
      status: Number(status), headers: { Location: "https://fixture.invalid/" },
    }));
    const backend = await createProvider("openai", "snapshot", signal, fetcher);
    await expect(backend.decide([], signal)).rejects.toMatchObject({ code, message: code });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it("distinguishes refusal, truncation, invalid decisions and oversized provider output", async () => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { refusal: "hidden " + canary } }] }))
      .mockResolvedValueOnce(completion(null, { content: "" }, "length"))
      .mockResolvedValueOnce(completion(null, { content: "malformed" }))
      .mockResolvedValueOnce(new Response("x".repeat(262145)));
    const backend = await createProvider("openai", "requested", signal, fetcher);
    await expect(backend.decide([], signal)).rejects.toMatchObject({ code: "MODEL_REFUSAL" });
    await expect(backend.decide([], signal)).rejects.toMatchObject({ code: "MODEL_TRUNCATED" });
    expect(parseDecision(await backend.decide([], signal))).toBe("MALFORMED_JSON");
    await expect(backend.decide([], signal)).rejects.toMatchObject({ code: "MODEL_RESPONSE_LIMIT" });
  });
  it.each(["ollama", "openai"])(
    "preserves decision decoding diagnostics at the %s boundary",
    async (provider) => {
      vi.stubEnv("OPENAI_API_KEY", canary);
      const wire = vi.fn<typeof fetch>();
      if (provider === "ollama") wire.mockResolvedValueOnce(tags());
      const backend = await createProvider(provider, "tiny", signal, wire);
      const fixtures: [unknown, string][] = [
        [null, "NO_DECISION_TEXT"],
        ["", "NO_DECISION_TEXT"],
        [" \n", "NO_DECISION_TEXT"],
        ["{malformed-" + canary, "MALFORMED_JSON"],
        ["null", "NON_OBJECT"],
        ["42", "NON_OBJECT"],
        [JSON.stringify(canary), "NON_OBJECT"],
        ["[]", "NON_OBJECT"],
        ["{}", "ENVELOPE_KEYS"],
        [JSON.stringify({ ...decision, disposition: "stop", answer: canary }), "FINISH_ANSWER"],
      ];
      for (const [content, reason] of fixtures) {
        const body =
          provider === "ollama"
            ? { done: true, message: { content } }
            : { model: "tiny", choices: [{ finish_reason: "stop", message: { content } }] };
        wire.mockResolvedValueOnce(Response.json(body));
        expect(parseDecision(await backend.decide([], signal))).toBe(reason);
      }
      wire.mockResolvedValueOnce(new Response("malformed outer HTTP payload " + canary));
      await expect(backend.decide([], signal)).rejects.toMatchObject({
        code: "MODEL_PROTOCOL",
        message: "MODEL_PROTOCOL",
      });
    },
  );
  it("aborts a pending provider stream and drops provider exception details", async () => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    const cancelled = vi.fn();
    const controller = new AbortController();
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new ReadableStream({ cancel: cancelled })))
      .mockRejectedValueOnce(new Error(canary));
    const backend = await createProvider("openai", "requested", signal, fetcher);
    const pending = backend.decide([], controller.signal);
    await new Promise(resolve => setImmediate(resolve));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(cancelled).toHaveBeenCalledOnce();
    await expect(backend.decide([], signal)).rejects.toThrow(/^MODEL_UNAVAILABLE$/u);
  });
  it("requires a valid structured response to mark doctor probed", async () => {
    vi.stubEnv("OPENAI_API_KEY", canary);
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(completion("model", {content: "{}"}));
    await expect(doctor({provider:"openai", model:"model", probe:true}, signal, fetcher)).rejects.toMatchObject({code:"PROBE_FAILED"});
  });
});
