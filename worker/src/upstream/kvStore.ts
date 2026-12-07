import type { StoredTokens, TokenStore, WarmthStatus } from "../../../src/core/tokenStore.js";

/**
 * Persistence shape inside KV. Stored as JSON under a single key.
 *
 * Architect Gate 1 note (ADR-032): KV is eventually consistent. Two concurrent
 * Worker invocations refreshing tokens may both write; the loser of the race
 * gets `invalid_grant` on the next call and the user must re-authorize. The
 * in-isolate auth mutex (src/core/client.ts) covers the common case;
 * cross-isolate races are accepted at v0.1.
 */
interface KvPayload {
  access_token: string;
  refresh_token: string;
  expires_at_ms: number;
}

const KEY = "freeagent:tokens";
const WARMTH_KEY = "freeagent:warmth";

export class KVTokenStore implements TokenStore {
  constructor(private readonly kv: KVNamespace) {}

  /** Persist the outcome of a scheduled-warmth run (Worker cron). */
  async saveWarmth(status: WarmthStatus): Promise<void> {
    await this.kv.put(WARMTH_KEY, JSON.stringify(status));
  }

  async getWarmth(): Promise<WarmthStatus | null> {
    const raw = await this.kv.get(WARMTH_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<WarmthStatus>;
      if (typeof parsed.lastRunAt !== "string" || typeof parsed.lastStatus !== "string") {
        return null;
      }
      return parsed as WarmthStatus;
    } catch {
      return null;
    }
  }

  async saveTokens(t: StoredTokens): Promise<void> {
    const payload: KvPayload = {
      access_token: t.accessToken,
      refresh_token: t.refreshToken,
      expires_at_ms: t.expiresAt.getTime(),
    };
    await this.kv.put(KEY, JSON.stringify(payload));
  }

  async loadTokens(): Promise<StoredTokens | null> {
    const raw = await this.kv.get(KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<KvPayload>;
      if (
        typeof parsed.access_token !== "string" ||
        typeof parsed.refresh_token !== "string" ||
        typeof parsed.expires_at_ms !== "number"
      ) {
        return null;
      }
      return {
        accessToken: parsed.access_token,
        refreshToken: parsed.refresh_token,
        expiresAt: new Date(parsed.expires_at_ms),
      };
    } catch {
      return null;
    }
  }

  async clear(): Promise<void> {
    await this.kv.delete(KEY);
  }

  describe(): string {
    return "Cloudflare KV (key=freeagent:tokens)";
  }
}
