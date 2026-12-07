import { OAuthProvider } from "@cloudflare/workers-oauth-provider";

import type { Env } from "./env.js";
import defaultHandler from "./oauth/authorize.js";
import mcpHandler from "./mcp/handler.js";
import { consoleLogger } from "./log.js";
import { warmTokens } from "./upstream/warmth.js";

/**
 * Composition root for the OAuth 2.1 protected FreeAgent MCP server.
 *
 * The library owns:
 *   - GET  /.well-known/oauth-authorization-server  (RFC 8414)
 *   - GET  /.well-known/oauth-protected-resource    (RFC 9728)
 *   - POST /oauth/token                              (token issuance + refresh)
 *   - POST /oauth/register                           (RFC 7591 DCR)
 *
 * We own (via `defaultHandler`):
 *   - GET  /authorize?admin=...                      (consent screen, admin-gated)
 *   - POST /authorize?admin=...                      (complete consent, admin-gated)
 *   - GET  /oauth/freeagent/callback                 (inner FreeAgent OAuth callback)
 *   - GET  /                                         (public health check)
 *
 * The library matches `apiRoute` first; anything starting with /mcp goes
 * directly to mcpHandler.fetch() with a validated AuthInfo + props.
 * Everything else falls through to defaultHandler.
 *
 * Security posture per ADR-033:
 *   - allowPlainPKCE: false  → S256 PKCE required (RFC 7636)
 *   - accessTokenTTL: 3600   → 1 hour access tokens
 *   - refresh tokens auto-rotate via library's two-token sliding window
 *   - Static bearer auth completely removed; OAuth is the only auth surface
 *   - DCR endpoint is wrapped in a 10/min/IP rate limit (DCR_RATELIMIT binding)
 */
const provider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: mcpHandler,
  defaultHandler: { fetch: (req, env, ctx) => defaultHandler.fetch(req, env, ctx) },

  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/oauth/token",
  clientRegistrationEndpoint: "/oauth/register",

  // ADR-064: write tools (freeagent_create_expense*, freeagent_update_bank_transaction_explanation,
  // and the receipt-upload tools) are gated by the `canWrite` capability flag in the MCP
  // handler — provably absent from tools/list when false — NOT by an OAuth scope. We deliberately do NOT
  // advertise a `freeagent.write` scope, because we do not (yet) enforce it
  // per-request; advertising an unenforced scope would be "scope theatre"
  // (Gate-2 security finding VULN-001). Per-request scope enforcement is a
  // documented future option (ADR-064 §7); until then the capability flag is the
  // honest, real gate.
  scopesSupported: ["freeagent.read"],
  allowImplicitFlow: false,
  allowPlainPKCE: false,
  disallowPublicClientRegistration: false,

  accessTokenTTL: 3600,
  // 1-year rotating refresh tokens (was 30d). Any regular use keeps a client
  // grant alive indefinitely; only a >1y dormant client must re-authorize.
  refreshTokenTTL: 365 * 24 * 3600,
  clientRegistrationTTL: 90 * 24 * 3600,
});

/**
 * Top-level fetch handler — wraps the OAuthProvider to insert a rate limit
 * on POST /oauth/register before the library handles it.
 *
 * DCR is unauthenticated by spec (RFC 7591); without a rate limit, a single
 * attacker can flood OAUTH_KV with junk client registrations. The library
 * doesn't expose a pre-handler hook for /register, so we intercept here.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/oauth/register") {
      const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
      try {
        const { success } = await env.DCR_RATELIMIT.limit({ key: ip });
        if (!success) {
          consoleLogger.warn(`/oauth/register rate-limited for ip=${ip}`);
          return new Response(
            JSON.stringify({ error: "rate_limit_exceeded", error_description: "Too many registration requests. Wait 60s." }),
            { status: 429, headers: { "Content-Type": "application/json", "Retry-After": "60" } },
          );
        }
      } catch (err) {
        // Don't fail-close if the rate limit binding has a transient error —
        // log and let the request through. The library still validates the
        // DCR payload.
        consoleLogger.error(
          `DCR_RATELIMIT error (failing open): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const response = await provider.fetch(request, env, ctx);

    // Top-level security headers applied to ALL responses:
    //  - HSTS preload: forces HTTPS for 2 years on this and all subdomains.
    //  - X-Content-Type-Options: prevents MIME sniffing.
    //  - Referrer-Policy: keeps the admin secret (when in URL) out of cross-
    //    origin referrer headers if the user clicks any link from a worker page.
    // X-Frame-Options / CSP are still set per-route where stricter values apply
    // (e.g. consent + admin pages forbid framing entirely).
    const headers = new Headers(response.headers);
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains; preload");
    headers.set("X-Content-Type-Options", "nosniff");
    if (!headers.has("Referrer-Policy")) {
      headers.set("Referrer-Policy", "no-referrer");
    }
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },

  /**
   * Scheduled handler (Cloudflare cron, daily `0 4 * * *`).
   *
   * Two jobs, both fire-and-forget via ctx.waitUntil():
   *  1. warmTokens — keeps the upstream FreeAgent refresh-token chain alive so
   *     it never lapses from inactivity (the "permanent fix" for token expiry).
   *  2. provider.scheduled — the OAuth library's own purge of expired tokens /
   *     grants / clients (also reaps stale DCR client registrations).
   *
   * warmTokens never throws (it records a WarmthStatus to KV on every path).
   * We still guard the library purge defensively.
   */
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(warmTokens(env));

    const maybeScheduled = (provider as unknown as {
      scheduled?: (c: ScheduledController, e: Env, x: ExecutionContext) => Promise<void>;
    }).scheduled;
    if (typeof maybeScheduled === "function") {
      ctx.waitUntil(
        maybeScheduled.call(provider, controller, env, ctx).catch((err: unknown) => {
          consoleLogger.error(
            `OAuth library purge failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }),
      );
    }
  },
};
