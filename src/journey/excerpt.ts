import { clip, normalize } from "./document.js";

/** A whole path starts/ends at a text edge, whitespace, quote, inline-code
 * delimiter or matching side of a bracket. URI continuations and ambiguous
 * sentence punctuation (e.g. dots, matrix parameters and commas) stay attached. */
function startsPath(char: string): boolean {
  return !char || /[\s"'(\[{<`]/u.test(char);
}

function endsPath(char: string): boolean {
  return !char || /[\s"')\]}>`]/u.test(char);
}

export function containsRoute(text: string, path: string, begin = 0, end = text.length): boolean {
  if (!path) return false;
  for (
    let at = text.indexOf(path, begin);
    at !== -1 && at + path.length <= end;
    at = text.indexOf(path, at + 1)
  ) {
    if (startsPath(text.charAt(at - 1)) && endsPath(text.charAt(at + path.length))) return true;
  }
  return false;
}

function matchedSpan(text: string, excerpt: string, path: string, visibleEnd: number): string | undefined {
  if (!excerpt) return undefined;
  for (
    let at = text.indexOf(excerpt);
    at !== -1 && at + excerpt.length <= visibleEnd;
    at = text.indexOf(excerpt, at + 1)
  ) {
    // Check the delimiter against the full normalized text, including a lookahead
    // after a clipped observation. Only span characters actually shown can match.
    // Do not find a verb inside a different word (e.g. FORGET /catalog).
    if (at > 0 && /[\p{L}\p{N}_]/u.test(excerpt[0]) && /[\p{L}\p{N}_]/u.test(text[at - 1])) continue;
    if (containsRoute(text, path, at, at + excerpt.length)) return text.slice(at, at + excerpt.length);
  }
  return undefined;
}

export interface ExcerptRead {
  coverage: "complete" | "clipped" | "redacted";
  matched?: string;
}

export function examineExcerpt(
  original: string,
  safe: string,
  visible: string,
  bytes: number,
  expected: string,
  path: string,
): ExcerptRead {
  const excerpt = normalize(expected);
  const matched = matchedSpan(safe, excerpt, path, visible.length);
  if (original !== safe) {
    const originalMatch = matchedSpan(original, excerpt, path, clip(original, bytes).length);
    if ((matched !== undefined) !== (originalMatch !== undefined)) return { coverage: "redacted" };
  }
  const coverage = visible.length === safe.length ? "complete" : "clipped";
  return matched === undefined ? { coverage } : { coverage, matched };
}
