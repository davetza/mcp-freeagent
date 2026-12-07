import type { FreeAgentConfig } from "./config.js";
import { FREEAGENT_AUTHORIZE_URL, FREEAGENT_TOKEN_URL } from "./config.js";
import type { StoredTokens } from "./tokenStore.js";

interface TokenEndpointResponse {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
  token_type?: string;
}

export class RefreshTokenRejectedError extends Error {
  readonly name = "RefreshTokenRejectedError" as const;
}

/**
 * Build the FreeAgent /approve_app URL the user is redirected to to begin the
 * OAuth flow. Caller is responsible for generating the `state` (CSRF token)
 * and storing or signing it.
 */
export function buildAuthorizeURL(config: FreeAgentConfig, state: string): string {
  const url = new URL(FREEAGENT_AUTHORIZE_URL);
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

function tokenResponseToStored(data: TokenEndpointResponse): StoredTokens {
  const lifetimeSeconds = data.expires_in ?? 3600;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: new Date(Date.now() + lifetimeSeconds * 1000),
  };
}

export async function exchangeCodeForTokens(
  config: FreeAgentConfig,
  code: string,
): Promise<StoredTokens> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
  });

  const response = await fetch(FREEAGENT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token exchange failed (${response.status}): ${text.slice(0, 300)}`);
  }

  return tokenResponseToStored((await response.json()) as TokenEndpointResponse);
}

export async function refreshAccessToken(
  config: FreeAgentConfig,
  refreshToken: string,
): Promise<StoredTokens> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    client_id: config.clientId,
    client_secret: config.clientSecret,
  });

  const response = await fetch(FREEAGENT_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  if (!response.ok) {
    const text = await response.text();
    if (response.status === 400 || response.status === 401) {
      throw new RefreshTokenRejectedError(
        `Refresh token rejected by FreeAgent (${response.status}). Re-authorization required.`,
      );
    }
    throw new Error(`Token refresh failed (${response.status}): ${text.slice(0, 300)}`);
  }

  return tokenResponseToStored((await response.json()) as TokenEndpointResponse);
}
