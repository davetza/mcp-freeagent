/**
 * FreeAgent OAuth app credentials + redirect URI for the current deployment.
 *
 * Both the local stdio MCP and the Cloudflare Worker construct this from
 * environment / secrets and pass it into the core client.
 */
export interface FreeAgentConfig {
  clientId: string;
  clientSecret: string;
  /**
   * Redirect URI registered against this OAuth app. Must match the URI sent
   * to FreeAgent's /v2/approve_app exactly.
   */
  redirectUri: string;
}

export const FREEAGENT_API_BASE = "https://api.freeagent.com/v2";
export const FREEAGENT_AUTHORIZE_URL = "https://api.freeagent.com/v2/approve_app";
export const FREEAGENT_TOKEN_URL = "https://api.freeagent.com/v2/token_endpoint";
