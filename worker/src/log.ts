import type { Logger } from "../../src/core/log.js";

/** Workers logger writes to console; picked up by `wrangler tail`. */
export const consoleLogger: Logger = {
  info: (m) => console.log(`[freeagent-mcp info] ${m}`),
  warn: (m) => console.warn(`[freeagent-mcp warn] ${m}`),
  error: (m) => console.error(`[freeagent-mcp error] ${m}`),
};
