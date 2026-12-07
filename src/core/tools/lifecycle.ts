import { peekTokenStatus } from "../client.js";
import type { FreeAgentContext } from "../context.js";
import type { WarmthStatus } from "../tokenStore.js";

export async function freeagentStatus(ctx: FreeAgentContext): Promise<{
  authorized: boolean;
  expires_at: string | null;
  expires_in_seconds: number | null;
  store: string;
  warmth?: WarmthStatus | null;
}> {
  const status = await peekTokenStatus(ctx);

  // Surface the scheduled-warmth status if the store provides it (Worker only;
  // the local stdio Keychain store has no cron and omits getWarmth).
  let warmth: WarmthStatus | null | undefined;
  if (typeof ctx.tokenStore.getWarmth === "function") {
    warmth = await ctx.tokenStore.getWarmth();
  }

  return {
    authorized: status.authorized,
    expires_at: status.expiresAt ? status.expiresAt.toISOString() : null,
    expires_in_seconds: status.expiresAt
      ? Math.round((status.expiresAt.getTime() - Date.now()) / 1000)
      : null,
    store: status.storeDescription,
    ...(warmth !== undefined ? { warmth } : {}),
  };
}
