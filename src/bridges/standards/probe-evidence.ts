import type { HttpResponse, SharedState } from "../../core/types.js";

export { isRecord } from "../../utils/record.js";

/** A denied, transient, or incomplete read cannot establish absence. */
export function unmeasured(response: HttpResponse): boolean {
  if (response.ok) return response.bodyIncomplete === true || response.status === 206 || response.headers["content-range"] !== undefined;
  const status = response.response?.status ?? response.error.statusCode;
  return response.error.kind !== "http_error" || !status || status === 401 || status === 403 ||
    status === 408 || status === 429 || status >= 500;
}

export function authDenied(response: HttpResponse): boolean {
  return !response.ok && response.error.kind === "http_error" &&
    (response.error.statusCode === 401 || response.error.statusCode === 403);
}

/** A conventional path behind a site-wide authentication gate proves nothing about the endpoint. */
export function missingControl(response: HttpResponse): boolean {
  return !response.ok && response.error.kind === "http_error" &&
    (response.error.statusCode === 404 || response.error.statusCode === 410);
}

/**
 * Source for `word` as JSON.parse or js-yaml can read it from a string: each character literal or as a \x, \u or
 * \U escape, with any number of YAML escaped line breaks between characters. js-yaml keeps only the low 16 bits of
 * a \U escape whose first digit is 8 or above, and drops the blank lines that follow an escaped line break. A body
 * with no match cannot hold the word, so it need not be parsed to look for it. ASCII words only.
 */
export function spelledWord(word: string, ignoreCase = false): string {
  const hex = (c: string) => c.charCodeAt(0).toString(16).padStart(2, "0").replace(/[a-f]/g, d => `[${d}${d.toUpperCase()}]`);
  const char = (c: string) => [...new Set(ignoreCase ? [c.toLowerCase(), c.toUpperCase()] : [c])]
    .map(form => `${form}|\\\\(?:x|u00|U(?:000000|[89a-fA-F][0-9a-fA-F]{3}00))${hex(form)}`).join("|");
  return [...word].map(c => `(?:${char(c)})`).join("(?:\\\\[\\r\\n][ \\t\\r\\n]*)*");
}

/**
 * Objects and arrays one JSON body may open and still be parsed. V8 keeps the keys of an object that are whole
 * numbers apart from its other keys: in a list as long as the highest of them when that is under 36 entries a key,
 * and in a table otherwise. A list counts by its length, 16 entries to a container, and a table as one container.
 * Parsed, the most a body within the response limit holds at this bound is about 72 MB, over half a bridge's heap.
 */
export const JSON_MAX_CONTAINERS = 250_000;
/** What readJson returns for a body past that bound, which no check can tell from a body it could not read. */
export const OVERSIZED = Symbol("oversized JSON");
const KEY_END = /\s*:/y;

/**
 * JSON.parse for a response body, behind a count of the containers it opens. JSON.parse builds every value before
 * it returns or throws, and a body of `{}` repeated holds twenty times its size: within the response limit, more
 * than a bridge's heap. A caller that holds as much already gives the length of the longest body it can add.
 */
export function readJson(body: string, maxLength = Infinity): unknown {
  if (body.length > maxLength) return OVERSIZED;
  // In sixteenths of a container.
  let weight = 0;
  // For the container open at each depth: how many of its keys are whole numbers, and the highest of them.
  const counts = [0], tops = [0];
  for (let i = 0; i < body.length; i++) {
    let code = body.charCodeAt(i);
    if (code === 34) {
      // To the closing quote. Text that is not JSON stops the parser where it stops being JSON, with no more built than counted.
      let index = 0, digits = 0;
      for (i++; i < body.length && (code = body.charCodeAt(i)) !== 34; i++) {
        // A digit written as an escape is the same key to V8.
        if (code === 92) code = body.startsWith("u003", ++i) ? body.charCodeAt(i += 4) : 0;
        // Up to ten digits with no leading zero: what V8 keeps as an index.
        if (digits >= 0 && digits < 10 && code >= 48 && code <= 57 && (!digits || index)) index = index * 10 + code - 48, digits++;
        else digits = -1;
      }
      if (digits > 0 && (KEY_END.lastIndex = i + 1, KEY_END.test(body))) {
        counts[counts.length - 1]++;
        tops[tops.length - 1] = Math.max(tops[tops.length - 1], index);
      }
    } else if (code === 123 || code === 91) {
      weight += 16;
      counts.push(0);
      tops.push(0);
    } else if ((code === 125 || code === 93) && counts.length > 1) {
      const count = counts.pop()!, length = tops.pop()! + 1;
      if (count) weight += length < 36 * count ? length : 16;
    }
    if (weight > JSON_MAX_CONTAINERS * 16) return OVERSIZED;
  }
  return JSON.parse(body);
}

export function incompleteHomepage(shared: SharedState): boolean {
  return shared.pageBody === undefined || (!!shared.pageResponse && unmeasured(shared.pageResponse));
}
