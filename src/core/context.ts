import type { FreeAgentConfig } from "./config.js";
import type { Logger } from "./log.js";
import type { TokenStore } from "./tokenStore.js";

/**
 * Bundle of dependencies passed to every core function. Each deployment
 * (local stdio, Cloudflare Worker) constructs one of these at startup or per
 * request.
 */
export interface FreeAgentContext {
  tokenStore: TokenStore;
  oauthConfig: FreeAgentConfig;
  logger: Logger;
}
