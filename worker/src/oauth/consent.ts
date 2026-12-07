import type { ClientInfo } from "@cloudflare/workers-oauth-provider";

const PAGE_STYLE =
  "font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; padding: 40px; max-width: 640px; margin: 0 auto; line-height: 1.5; color: #111;";

function escape(s: string): string {
  // Covers attribute context: & < > " ' — single quote was missing in earlier
  // version (architect Gate 2 finding). PKCE code_challenge uses URL-safe
  // base64 (- and _) which are not in this character class, so verbatim.
  return s.replace(/[<>&"']/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" }[c] ?? c),
  );
}

/**
 * Static page rendered when /authorize is hit without (or with the wrong)
 * admin secret. Deliberately does NOT distinguish between "missing" and
 * "wrong" — both render the same text to avoid leaking whether someone has
 * guessed any prefix of the secret.
 *
 * The page returns HTTP 200 (not 401) because there's no www-authenticate
 * challenge to send — the admin secret isn't part of the OAuth spec; it's
 * an out-of-band gate we layer on top.
 */
/**
 * Render the admin gate page.
 *
 * If the URL carries OAuth params (indicating the user arrived from a real
 * MCP client redirect), the page shows a form with a password field that
 * (with JS) JS-redirects back to /authorize with admin= appended, OR (without
 * JS) submits a GET form that lands at the same URL with admin in query
 * string — both code paths converge.
 *
 * TODO(security): admin secret currently flows through the URL after submit
 * which leaves it in browser history. Long-term hardening per ADR-033 is a
 * POST-based admin gate setting a session cookie. Out of scope for v0.3.
 */
export function adminRequiredPage(currentUrl: string): Response {
  let inOAuthFlow = false;
  try {
    const u = new URL(currentUrl);
    inOAuthFlow = u.searchParams.get("response_type") === "code" && !!u.searchParams.get("client_id");
  } catch {
    /* fall through with inOAuthFlow=false */
  }

  // Inline `onsubmit` JS rebuilds the URL with admin= appended without
  // touching innerHTML. URL().searchParams.set can only mutate the named
  // param — no open-redirect surface. Without JS, the form falls back to
  // a GET submit (preserving existing query params) which lands at the
  // same handler. Confirmed safe in architect review.
  // Build hidden inputs for every existing query param EXCEPT `admin`.
  // RFC 8707 `resource` and any other repeated keys are handled by iterating
  // `getAll(key)` rather than just `get(key)`. Values are already validated
  // by @cloudflare/workers-oauth-provider (DCR redirect_uri allowlist, etc.)
  // before this page renders — but HTML-escape defensively all the same.
  let hiddenInputs = "";
  if (inOAuthFlow) {
    const u = new URL(currentUrl);
    const seenKeys = new Set<string>();
    u.searchParams.forEach((_value, key) => {
      if (key === "admin" || seenKeys.has(key)) return;
      seenKeys.add(key);
      for (const value of u.searchParams.getAll(key)) {
        hiddenInputs += `  <input type="hidden" name="${escape(key)}" value="${escape(value)}">\n`;
      }
    });
  }

  const formBlock = inOAuthFlow
    ? `<p id="lead">An OAuth client is requesting authorization. Enter the admin secret to continue.</p>
<form method="get" action="/authorize" style="margin-top: 24px;">
${hiddenInputs}  <input type="password" name="admin" required autofocus
         autocomplete="one-time-code" data-1p-ignore data-lpignore="true"
         aria-label="Admin secret" aria-describedby="lead"
         placeholder="Admin secret"
         style="width: 100%; padding: 12px; font-size: 16px; border: 1px solid #ccc; border-radius: 6px; box-sizing: border-box; font-family: monospace;">
  <button type="submit"
          style="margin-top: 12px; background: #111; color: white; border: 0; padding: 12px 24px; font-size: 16px; border-radius: 6px; cursor: pointer;">
    Continue
  </button>
</form>
<p style="color: #888; font-size: 13px; margin-top: 24px;">If you are <em>not</em> the operator of this MCP server, you cannot proceed. This server is single-tenant.</p>`
    : `<p>This endpoint is the OAuth consent flow for the FreeAgent MCP server. Reach it from an MCP client (Cowork, claude.ai, Claude Code) — it doesn't do anything useful on its own.</p>`;

  const body = `<!doctype html>
<html><body style="${PAGE_STYLE}">
<h1 style="color: #111;">FreeAgent MCP Authorization</h1>
${formBlock}
</body></html>`;
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      // No JS on this page anymore — pin the policy to forbid all scripts.
      "Content-Security-Policy": "default-src 'self'; script-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      // Auth pages must never be cached: browser cache or CDN cache replaying
      // an old form (with broken inline JS, in this incident) blocks recovery.
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      "Pragma": "no-cache",
    },
  });
}

interface ConsentScreenParams {
  client: ClientInfo;
  scope: string[];
  /** The `?admin=` value, threaded through to the confirm POST. */
  adminSecret: string;
  /** The full OAuth authorization request URL (with admin redacted) for context. */
  requestUrl: string;
}

/**
 * Consent page shown after the admin gate passes. Renders the client's
 * advertised display name + redirect_uri + requested scopes, with a
 * confirm button that POSTs back to the same URL.
 *
 * The admin secret is embedded as a hidden form field — the consent POST
 * is still gated on it, so a CSRF or open-redirect on the GET cannot
 * complete the authorization without also stealing the admin secret.
 */
export function consentPage(params: ConsentScreenParams): Response {
  const { client, scope, adminSecret, requestUrl } = params;
  const name = client.clientName ?? client.clientId;
  const redirects = client.redirectUris.map((u) => `<li><code>${escape(u)}</code></li>`).join("");
  const scopes = scope.length
    ? scope.map((s) => `<li><code>${escape(s)}</code></li>`).join("")
    : "<li>(none requested — implicit default scope)</li>";

  const body = `<!doctype html>
<html><body style="${PAGE_STYLE}">
<h1>Approve FreeAgent MCP Access</h1>
<p>An OAuth client is requesting access to your FreeAgent MCP server.</p>

<h3>Client</h3>
<p><strong>${escape(name)}</strong><br>
<span style="color: #666; font-size: 13px;">client_id: <code>${escape(client.clientId)}</code></span></p>

<h3>Redirect URIs registered for this client</h3>
<ul>${redirects}</ul>

<h3>Scopes requested</h3>
<ul>${scopes}</ul>

<form method="POST" action="${escape(requestUrl)}" style="margin-top: 32px;">
  <input type="hidden" name="admin" value="${escape(adminSecret)}">
  <button type="submit" style="background: #22c55e; color: white; border: 0; padding: 12px 24px; font-size: 16px; border-radius: 6px; cursor: pointer;">Approve</button>
</form>

<p style="color: #666; font-size: 13px; margin-top: 32px;">If you did not initiate this request, close this tab. No tokens will be issued.</p>
</body></html>`;

  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy": "frame-ancestors 'none'",
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      "Pragma": "no-cache",
    },
  });
}
