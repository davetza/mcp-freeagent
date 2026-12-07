/**
 * Transport-agnostic logger interface. Local impl writes to stderr (so MCP
 * stdio stays clean); worker impl writes to console.log (picked up by
 * `wrangler tail`).
 */
export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
