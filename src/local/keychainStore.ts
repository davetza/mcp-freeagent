import { Entry } from "@napi-rs/keyring";
import type { StoredTokens, TokenStore } from "../core/tokenStore.js";

const SERVICE = "com.example.freeagent-mcp";

const ACCOUNTS = {
  accessToken: "access_token",
  refreshToken: "refresh_token",
  expiresAt: "expires_at",
} as const;

function entry(account: string): Entry {
  return new Entry(SERVICE, account);
}

function safeGet(account: string): string | null {
  try {
    const value = entry(account).getPassword();
    return value && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export class KeychainTokenStore implements TokenStore {
  async saveTokens(t: StoredTokens): Promise<void> {
    entry(ACCOUNTS.accessToken).setPassword(t.accessToken);
    entry(ACCOUNTS.refreshToken).setPassword(t.refreshToken);
    entry(ACCOUNTS.expiresAt).setPassword(String(t.expiresAt.getTime()));
  }

  async loadTokens(): Promise<StoredTokens | null> {
    const accessToken = safeGet(ACCOUNTS.accessToken);
    const refreshToken = safeGet(ACCOUNTS.refreshToken);
    const expiresAtRaw = safeGet(ACCOUNTS.expiresAt);

    if (!accessToken || !refreshToken || !expiresAtRaw) {
      return null;
    }

    const ms = Number(expiresAtRaw);
    if (!Number.isFinite(ms)) return null;
    return { accessToken, refreshToken, expiresAt: new Date(ms) };
  }

  async clear(): Promise<void> {
    for (const account of Object.values(ACCOUNTS)) {
      try {
        entry(account).deletePassword();
      } catch {
        /* best-effort */
      }
    }
  }

  describe(): string {
    return `macOS Keychain (service=${SERVICE})`;
  }
}
