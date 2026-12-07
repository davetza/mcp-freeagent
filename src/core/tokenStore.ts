/**
 * Transport-agnostic FreeAgent token persistence.
 *
 * Implemented by:
 *  - `KeychainTokenStore` (src/local/keychainStore.ts) — macOS Keychain
 *  - `KVTokenStore` (worker/src/kvStore.ts) — Cloudflare KV
 *
 * Implementations MUST be atomic at the read-side: `loadTokens()` returns the
 * full triple or null. `saveTokens()` MUST overwrite all three fields, never
 * partially update. Implementations are NOT expected to provide cross-process
 * locking; the in-process refresh mutex in client.ts is the only serialization
 * guarantee.
 */

export interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
}

/**
 * Result of the most recent scheduled token-warmth refresh (Worker cron only).
 * Lets `freeagent_status` report whether the background warmth job is healthy.
 */
export interface WarmthStatus {
  /** ISO timestamp of the last scheduled run. */
  lastRunAt: string;
  /** Outcome of the last scheduled run. */
  lastStatus: "refreshed" | "skipped_fresh" | "no_tokens" | "invalid_grant" | "error";
  /** Optional human-readable detail (error class, skip reason). */
  detail?: string;
}

export interface TokenStore {
  saveTokens(t: StoredTokens): Promise<void>;
  loadTokens(): Promise<StoredTokens | null>;
  clear(): Promise<void>;
  /** Identifying name for diagnostics (Keychain service / KV namespace). */
  describe(): string;
  /**
   * Optional: read the last scheduled-warmth status. Only the Worker's
   * KV-backed store implements this (cron is a Worker-only concept); the
   * local stdio Keychain store omits it (returns undefined method).
   */
  getWarmth?(): Promise<WarmthStatus | null>;
}
