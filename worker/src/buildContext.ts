import type { FreeAgentConfig } from "../../src/core/config.js";
import type { FreeAgentContext } from "../../src/core/context.js";

import type { Env } from "./env.js";
import { KVTokenStore } from "./upstream/kvStore.js";
import { consoleLogger } from "./log.js";

/**
 * Inner FreeAgent OAuth callback URL. Bumped from /oauth/callback to
 * /oauth/freeagent/callback to keep the path namespace clean alongside the
 * library-owned /oauth/* endpoints (token, register).
 */
export function freeagentCallbackURL(env: Env): string {
  return `https://${env.WORKER_PUBLIC_HOST}/oauth/freeagent/callback`;
}

function buildOAuthConfig(env: Env): FreeAgentConfig {
  return {
    clientId: env.FREEAGENT_CLIENT_ID,
    clientSecret: env.FREEAGENT_CLIENT_SECRET,
    redirectUri: freeagentCallbackURL(env),
  };
}

export function buildContext(env: Env): FreeAgentContext {
  return {
    tokenStore: new KVTokenStore(env.FREEAGENT_KV),
    oauthConfig: buildOAuthConfig(env),
    logger: consoleLogger,
  };
}
