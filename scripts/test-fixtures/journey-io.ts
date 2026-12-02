// Subprocess-only synthetic dependencies. Product and provider requests never reach a socket.
import { registerHooks } from "node:module";
import dns from "node:dns/promises";

const status = process.env.JOURNEY_TEST_MODE;
const canary = process.env.OPENAI_API_KEY!;
dns.lookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as unknown as typeof dns.lookup;
// The Journey transport imports undici directly. Intercept that dependency as well as global fetch.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== "undici") return next(specifier, context);
    return { url: "data:text/javascript," + encodeURIComponent(
      'export class Agent { async destroy() {} } export const fetch = (url, init) => globalThis.fixtureProduct(url, init);'
    ), shortCircuit: true };
  }
});
Object.assign(globalThis, {
  fixtureProduct(url: string, init: RequestInit) {
    if (init.method !== "GET" || String(url).includes(canary) || JSON.stringify(init.headers).includes(canary)) {
      process.send?.("unsafe-product");
      throw new Error("unexpected product request");
    }
    const path = new URL(url).pathname;
    if (path === "/docs/") return new Response('<a href="/docs/quickstart">Quickstart</a>', { headers: { "content-type": "text/html" } });
    if (path === "/docs/quickstart") return new Response("GET /v1/items returns catalog entries. " + canary, { headers: { "content-type": "text/plain" } });
    if (path === "/v1/items") return Response.json({ items: [{ sku: "DEMO-001" }] });
    throw new Error("unexpected product path");
  }
});
globalThis.fetch = async (input, init) => {
  if (input !== "https://api.openai.com/v1/chat/completions") throw new Error("unexpected provider");
  const { messages } = JSON.parse(String(init?.body));
  if (JSON.stringify(messages).includes(canary)) {
    process.send?.("unsafe-history");
    throw new Error("unexpected credential");
  }
  const feedback = JSON.parse(messages.at(-1).content);
  const latest = feedback.kind === "decision_correction" ? JSON.parse(messages.at(-2).content) : feedback;
  if ((status === "interrupt" || status === "second-signal") && latest.id.startsWith("a2-")) {
    process.send?.("pending");
    await new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => {
      // Dispatch during cancellation so the second signal cannot race process shutdown.
      if (status === "second-signal") process.emit("SIGTERM", "SIGTERM");
      process.send?.("aborted");
      reject(new Error("cancelled"));
    }, { once: true }));
  }
  let turn;
  if (status === "invalid" || (status === "recover" && latest.links?.length && feedback.kind !== "decision_correction"))
    turn = { action: "open_link", linkId: canary, evidenceIds: [canary] };
  else if (status === "decline") turn = { action: "finish", disposition: "clarify", answer: null, evidenceIds: [latest.id] };
  else if (latest.links?.length) turn = { action: "open_link", linkId: latest.links[0].linkId };
  else if (latest.kind === "page") turn = { action: "get_api", path: "/v1/items" };
  else turn = { action: "finish", disposition: "answer", answer: "Catalog " + canary, evidenceIds: [latest.id] };
  const content = JSON.stringify(Object.assign({ linkId: null, path: null, disposition: null, answer: null, evidenceIds: [] }, turn));
  return Response.json({ model: "fixture-snapshot", choices: [{ finish_reason: "stop", message: { content } }] });
};
