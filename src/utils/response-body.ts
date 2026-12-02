import type { Response } from "undici";

/** Keep memory proportional to bytes read, including streams that deliver many small chunks. */
async function readBoundedBody(response: Response, maxBytes: number, signal: AbortSignal, binary: boolean) {
  const reader = response.body?.getReader();
  let bytes = new Uint8Array(0);
  let length = 0;
  let incomplete = false;
  if (!reader) return { bytes, incomplete };
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      const take = Math.min(value.length, maxBytes - length);
      const end = length + take;
      if (end > bytes.length) {
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, bytes.length * 2, 1024)));
        grown.set(bytes);
        bytes = grown;
      }
      bytes.set(value.subarray(0, take), length);
      length = end;
      if (take < value.length) {
        incomplete = true;
        break;
      }
    }
  } catch (error) {
    if (binary) throw error;
    incomplete = true;
  } finally {
    signal.removeEventListener("abort", stop);
    try { await reader.cancel(); } catch { /* already closed */ }
  }
  return { bytes: bytes.subarray(0, length), incomplete };
}

/** A cancelled or truncated text read retains the observed prefix and marks it incomplete. */
export async function readBodyStream(response: Response, maxBytes: number, signal: AbortSignal): Promise<{ body: string; bodyIncomplete?: true }> {
  const { bytes, incomplete } = await readBoundedBody(response, maxBytes, signal, false);
  const declared = response.headers.get("content-type")?.match(/;\s*charset\s*=\s*["']?([^"';\s]+)/i)?.[1];
  let charset = declared;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) charset = "utf-8";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) charset = "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) charset = "utf-16be";
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(charset); }
  catch { decoder = new TextDecoder(); }
  const body = decoder.decode(bytes);
  return incomplete ? { body, bodyIncomplete: true } : { body };
}

export async function readBodyBytes(response: Response, maxBytes: number, signal: AbortSignal): Promise<Uint8Array | null> {
  const { bytes, incomplete } = await readBoundedBody(response, maxBytes, signal, true);
  return incomplete ? null : bytes;
}
