import { Hono } from "hono";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

import type { Env } from "../env.js";
import { errorPage, successPage } from "../html.js";
import { consoleLogger } from "../log.js";

import { adminRequiredPage, consentPage } from "./consent.js";
import { checkAdminSecret, redactAdminParam } from "./adminGate.js";
import { handleFreeagentCallback } from "./freeagentCallback.js";
import { handleReceiptUpload } from "../receipts/endpoint.js";

/**
 * defaultHandler for @cloudflare/workers-oauth-provider.
 *
 * The library routes:
 *   - GET /authorize           → consent screen (admin-gated)
 *   - POST /authorize          → completeAuthorization (admin-gated)
 *   - GET /oauth/freeagent/callback → inner FreeAgent OAuth callback (public)
 *   - Anything else            → 404 from this handler
 *
 * The library itself owns:
 *   - GET /.well-known/oauth-authorization-server
 *   - GET /.well-known/oauth-protected-resource
 *   - POST /oauth/token  (or whichever URL is configured)
 *   - POST /oauth/register
 *
 * Anything matching `apiRoute` (/mcp) bypasses this handler entirely.
 */

interface ExtendedEnv extends Env {
  OAUTH_PROVIDER: OAuthHelpers;
}

const app = new Hono<{ Bindings: ExtendedEnv }>();

// ============================================================
// GET /authorize — render consent screen (admin-gated)
// ============================================================
app.get("/authorize", async (c) => {
  const url = new URL(c.req.url);
  const adminProvided = url.searchParams.get("admin");
  const adminCorrect = checkAdminSecret(adminProvided, c.env.ADMIN_SECRET);

  consoleLogger.info(
    `GET /authorize from ${c.req.header("cf-connecting-ip") ?? "?"} url=${redactAdminParam(c.req.url)}`,
  );

  if (!adminCorrect) {
    return adminRequiredPage(c.req.url);
  }

  // Admin gate passed — parse the OAuth request and show consent.
  let authRequest;
  try {
    authRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // S5 hardening: redact the message before logging — if the library ever
    // echoes a query param into its error, admin secret could leak otherwise.
    consoleLogger.warn(`parseAuthRequest failed: ${redactAdminParam(message)}`);
    // Don't surface the raw library error to the user either — could include
    // query-param content (including admin) and we already redact in logs.
    return errorPage(400, "Invalid OAuth Request", "The OAuth authorization request could not be parsed. Re-initiate from your MCP client.");
  }

  const client = await c.env.OAUTH_PROVIDER.lookupClient(authRequest.clientId);
  if (!client) {
    return errorPage(400, "Unknown Client", `No registered OAuth client with id ${authRequest.clientId}.`);
  }

  // Render the consent page. Admin secret threaded through to the POST so
  // the confirm step is also gated.
  return consentPage({
    client,
    scope: authRequest.scope ?? [],
    adminSecret: adminProvided!,
    requestUrl: c.req.url, // includes admin= and the OAuth params
  });
});

// ============================================================
// POST /authorize — complete consent (admin-gated)
// ============================================================
app.post("/authorize", async (c) => {
  // Form body OR query string can carry admin. Check both.
  const form = await c.req.formData().catch(() => new FormData());
  const adminFromForm = (form.get("admin") as string | null) ?? null;
  const adminFromQuery = new URL(c.req.url).searchParams.get("admin");
  const adminProvided = adminFromForm ?? adminFromQuery;
  const adminCorrect = checkAdminSecret(adminProvided, c.env.ADMIN_SECRET);

  if (!adminCorrect) {
    consoleLogger.warn(`POST /authorize without valid admin secret — refused`);
    return adminRequiredPage(c.req.url);
  }

  let authRequest;
  try {
    authRequest = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    consoleLogger.warn(`POST parseAuthRequest failed: ${redactAdminParam(message)}`);
    return errorPage(400, "Invalid OAuth Request", "The OAuth authorization request could not be parsed. Re-initiate from your MCP client.");
  }

  // Single-tenant: all approved clients bind to the same FreeAgent tuple.
  // userId is constant; props carry no per-client variation at v0.3.
  // The tokenExchangeCallback populates accessTokenProps with the live
  // FreeAgent tuple at exchange/refresh time so /mcp doesn't need a KV
  // hop on the hot path.
  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request: authRequest,
    userId: "david",
    metadata: {
      issued_at: new Date().toISOString(),
      client_name: (await c.env.OAUTH_PROVIDER.lookupClient(authRequest.clientId))?.clientName,
    },
    scope: authRequest.scope ?? ["freeagent.read"],
    props: { tenant: "david" },
  });

  consoleLogger.info(
    `Consent approved for client=${authRequest.clientId} → redirecting to ${new URL(redirectTo).origin}/...`,
  );

  return Response.redirect(redirectTo, 302);
});

// ============================================================
// GET /oauth/freeagent/callback — inner FreeAgent OAuth dance
// ============================================================
// Cast: handleFreeagentCallback only reads base Env fields; ExtendedEnv
// is a superset that adds OAUTH_PROVIDER which the callback doesn't touch.
app.get("/oauth/freeagent/callback", (c) =>
  handleFreeagentCallback(c as unknown as Parameters<typeof handleFreeagentCallback>[0]),
);

// ============================================================
// PUT /receipt-upload/:token — presigned receipt upload (capability-URL auth)
// ============================================================
// Non-/mcp route → lands here. Auth is the short-lived HMAC signature in the
// query (minted by the OAuth-gated freeagent_prepare_receipt_upload tool); the
// handler verifies it BEFORE reading the body. See receipts/endpoint.ts.
// Cast mirrors the callback route: ExtendedEnv is a superset of Env; the handler
// only reads base-Env bindings.
app.put("/receipt-upload/:token", (c) =>
  handleReceiptUpload(c as unknown as Parameters<typeof handleReceiptUpload>[0]),
);

// ============================================================
// Health check — public, no auth
// ============================================================
app.get("/", (c) =>
  c.text(
    "freeagent-mcp (OAuth 2.1 protected)\n" +
      "Endpoints:\n" +
      "  POST /mcp                                  — MCP Streamable HTTP (requires OAuth bearer)\n" +
      "  GET  /authorize?admin=...                  — Consent screen (admin-gated)\n" +
      "  POST /authorize?admin=...                  — Approve client (admin-gated)\n" +
      "  GET  /oauth/freeagent/callback             — Inner FreeAgent OAuth callback\n" +
      "  PUT  /receipt-upload/<token>?exp=&sig=      — Presigned receipt upload (capability-URL auth)\n" +
      "  GET  /.well-known/oauth-authorization-server — RFC 8414 metadata (library)\n" +
      "  GET  /.well-known/oauth-protected-resource — RFC 9728 metadata (library)\n" +
      "  POST /oauth/token                          — Token endpoint (library)\n" +
      "  POST /oauth/register                       — Dynamic Client Registration (library)\n",
    200,
  ),
);

// 404 for any other path
app.all("*", (c) => c.text("Not found", 404));

export default app;

// Re-export successPage so other modules can import from a single place
export { successPage };
