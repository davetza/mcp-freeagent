import { refreshAccessToken, RefreshTokenRejectedError } from "../../../src/core/freeagentAuth.js";
import type { WarmthStatus } from "../../../src/core/tokenStore.js";

import type { Env } from "../env.js";
import { buildContext } from "../buildContext.js";
import { KVTokenStore } from "./kvStore.js";
import { consoleLogger } from "../log.js";

/**
 * Refresh threshold: refresh the upstream FreeAgent token only when it's within
 * this window of expiry. The daily cron + this window means the refresh token
 * gets exercised roughly every few days (well inside any FreeAgent inactivity
 * lapse), without rotating on every single run. Architect ADR-041.
 */
const REFRESH_IF_WITHIN_MS = 48 * 60 * 60 * 1000;

/**
 * Scheduled token-warmth job (Cloudflare cron). Keeps the upstream FreeAgent
 * refresh-token chain alive so it never lapses from inactivity — independent of
 * whether the user makes any MCP calls.
 *
 * Contract (architect ADR-041):
 *  - MUST be wrapped in ctx.waitUntil() by the caller, or the runtime kills it
 *    mid-flight.
 *  - MUST NOT throw — an unhandled throw in scheduled() is completely silent.
 *    All paths record a WarmthStatus to KV and log to stderr (wrangler tail).
 *  - On invalid_grant, does NOT clear tokens — leaves them so the user-facing
 *    on-demand path (which DOES clear) decides, and records a needs-reauth
 *    status that freeagent_status surfaces.
 */
export async function warmTokens(env: Env): Promise<void> {
  const store = new KVTokenStore(env.FREEAGENT_KV);
  const ctx = buildContext(env);
  const now = Date.now();

  const record = async (status: WarmthStatus["lastStatus"], detail?: string): Promise<void> => {
    const w: WarmthStatus = { lastRunAt: new Date(now).toISOString(), lastStatus: status, detail };
    try {
      await store.saveWarmth(w);
    } catch (err) {
      consoleLogger.error(`warmth: failed to persist status: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  try {
    const tokens = await store.loadTokens();
    if (!tokens) {
      consoleLogger.info("warmth: no tokens stored — nothing to refresh (user hasn't authorized).");
      await record("no_tokens");
      return;
    }

    const msUntilExpiry = tokens.expiresAt.getTime() - now;
    if (msUntilExpiry > REFRESH_IF_WITHIN_MS) {
      consoleLogger.info(
        `warmth: token fresh (${Math.round(msUntilExpiry / 3600000)}h to expiry) — skipping refresh.`,
      );
      await record("skipped_fresh", `${Math.round(msUntilExpiry / 3600000)}h remaining`);
      return;
    }

    consoleLogger.info(
      `warmth: token within ${REFRESH_IF_WITHIN_MS / 3600000}h of expiry — refreshing.`,
    );
    const next = await refreshAccessToken(ctx.oauthConfig, tokens.refreshToken);
    await store.saveTokens(next);
    consoleLogger.info(`warmth: refreshed; new expiry ${next.expiresAt.toISOString()}.`);
    await record("refreshed");
  } catch (err) {
    if (err instanceof RefreshTokenRejectedError) {
      consoleLogger.error(
        "warmth: FreeAgent refresh token rejected (invalid_grant). Manual re-authorization required.",
      );
      await record("invalid_grant", "FreeAgent rejected the refresh token; re-run /authorize.");
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    consoleLogger.error(`warmth: refresh failed: ${message}`);
    await record("error", message.slice(0, 200));
  }
}
