import { isNonPublicIp } from '../utils/ssrf.js';
import { parseHttpUrl } from '../utils/url.js';

export function isCanonicalPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') &&
    !value.includes('//') && !/[^A-Za-z0-9._~/-]/u.test(value) &&
    !value.split('/').some(segment => segment === '.' || segment === '..');
}

export function isDocsPath(path: string, prefixes: readonly string[]): boolean {
  return isCanonicalPath(path) && prefixes.some(prefix => path.startsWith(prefix));
}

/** Parse only an authority, so URL normalization cannot erase a supplied path. */
export function canonicalOrigin(value: unknown): string {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@%\\\s]+\/?$/iu.test(value) ||
      /[\p{Cc}\p{Bidi_Control}]/u.test(value)) {
    throw new Error('expected a public HTTPS origin without credentials, path, query or fragment');
  }
  let url: URL;
  try {
    url = parseHttpUrl(value);
  } catch {
    throw new Error('invalid HTTPS origin');
  }
  const host = url.hostname.replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
  if (url.port || host === 'localhost' || host.endsWith('.localhost') || isNonPublicIp(host)) {
    throw new Error('expected a public HTTPS origin on the default port');
  }
  return url.origin;
}

/** Fragments have no effect on a static GET. Resolve relative references against
 * the actual response URL, never an HTML base element or a model-supplied URL.
 */
export function resolveDocsLink(href: string, pageUrl: string, docsOrigin: string, prefixes: readonly string[]): string | null {
  const reference = href.split('#', 1)[0];
  if (/[?%\\\s\p{Cc}]/u.test(reference)) return null;
  // The URL constructor intentionally tolerates empty credentials, malformed
  // schemes and extra leading slashes. Treat those as unusable references.
  if (/^[a-z][a-z\d+.-]*:/iu.test(reference) && !/^https:\/\//iu.test(reference)) return null;
  if (/^(?:https:)?\/\/(?:\/|[^/]*@)/iu.test(reference)) return null;
  try {
    const url = parseHttpUrl(reference, pageUrl);
    return url.origin === docsOrigin && isDocsPath(url.pathname, prefixes) ? url.pathname : null;
  } catch {
    return null;
  }
}
