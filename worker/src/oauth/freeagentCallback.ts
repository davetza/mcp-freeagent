import type { Context } from "hono";
import type { Env } from "../env.js";
import { exchangeCodeForTokens } from "../../../src/core/freeagentAuth.js";
import { buildContext } from "../buildContext.js";
import { errorPage, successPage } from "../html.js";
import { verifySignedState } from "../upstream/signedState.js";

/**
 * GET /oauth/callback
 *
 * Public — no bearer required. FreeAgent redirects the user's browser here
 * after they approve the app. We verify the signed state, exchange the code
 * for tokens, persist to KV, and render a success page.
 *
 * Security boundary: the signed state is the CSRF guard. The auth code itself
 * is single-use and tied to the FreeAgent OAuth app. The code is exchanged
 * server-side with our client_secret, so a leaked code is harmless without
 * the secret.
 */
export async function handleFreeagentCallback(c: Context<{ Bindings: Env }>): Promise<Response> {
  const code = c.req.query("code");
  const state = c.req.query("state");
  const errParam = c.req.query("error");

  if (errParam) {
    return errorPage(400, "Authorization Failed", `FreeAgent returned: ${errParam}`);
  }
  if (!code) {
    return errorPage(400, "Authorization Failed", "Missing authorization code in callback.");
  }
  if (!state) {
    return errorPage(400, "Authorization Failed", "Missing state parameter.");
  }

  const valid = await verifySignedState(c.env.STATE_SIGNING_SECRET, state);
  if (!valid) {
    return errorPage(
      400,
      "Authorization Failed",
      "State parameter is invalid or expired (>10 min). Re-initiate /authorize and complete the flow within 10 minutes.",
    );
  }

  try {
    const ctx = buildContext(c.env);
    const tokens = await exchangeCodeForTokens(ctx.oauthConfig, code);
    await ctx.tokenStore.saveTokens(tokens);
    ctx.logger.info(
      `Authorization succeeded; tokens persisted. Expires ${tokens.expiresAt.toISOString()}.`,
    );
    return successPage();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return errorPage(500, "Authorization Failed", `Token exchange failed: ${message}`);
  }
}
