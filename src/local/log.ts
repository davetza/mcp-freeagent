import type { Logger } from "../core/log.js";

function write(level: string, message: string): void {
  // stdout is reserved for the MCP stdio transport; diagnostics go to stderr.
  process.stderr.write(`[freeagent-mcp ${level}] ${message}\n`);
}

export const stderrLogger: Logger = {
  info: (m) => write("info", m),
  warn: (m) => write("warn", m),
  error: (m) => write("error", m),
};
