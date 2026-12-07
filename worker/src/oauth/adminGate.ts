/**
 * Admin-secret gate for /authorize.
 *
 * The OAuth flow's /authorize endpoint is reachable by anyone on the public
 * internet (it's referenced from /.well-known/oauth-authorization-server, so
 * Cowork / claude.ai / any MCP client can find it). Without an extra gate,
 * any random visitor could complete the consent flow and attach themselves
 * as an OAuth client to the single tenant's FreeAgent account.
 *
 * The pre-shared ADMIN_SECRET (Wrangler secret) is appended to the /authorize
 * URL as ?admin=<secret>. Constant-time-compared at the top of the consent
 * flow. Without it, the flow renders a 200 instruction page and never calls
 * completeAuthorization().
 *
 * The compare is constant-time to defend against timing side channels — even
 * though `crypto.timingSafeEqual` is overkill for a single-user setup, it
 * costs nothing and removes a class of vulnerability from the threat model.
 */
export function constantTimeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function checkAdminSecret(provided: string | null, expected: string): boolean {
  if (!provided || !expected) return false;
  return constantTimeStringEqual(provided, expected);
}

/**
 * Strip the `admin` query parameter from a URL before it can be logged.
 *
 * Cloudflare's access logs and Workers observability redact request bodies
 * and headers but log URLs verbatim — so admin=<secret> in the URL would
 * leak to logs unless we sanitize before logging.
 */
export function redactAdminParam(urlString: string): string {
  // S2 hardening: case-insensitive match. URLSearchParams is case-sensitive
  // and ?ADMIN=<secret> (uppercase) would have leaked through the prior
  // implementation. Walk all params and redact any case-variant.
  try {
    const u = new URL(urlString);
    const keysToRedact: string[] = [];
    u.searchParams.forEach((_value, key) => {
      if (key.toLowerCase() === "admin") keysToRedact.push(key);
    });
    for (const key of keysToRedact) {
      u.searchParams.set(key, "<redacted>");
    }
    return u.toString();
  } catch {
    return urlString.replace(/([?&])([Aa][Dd][Mm][Ii][Nn])=[^&]+/g, "$1$2=<redacted>");
  }
}
