import { describe, it, expect } from "vitest";
import mcpHandler from "../worker/src/mcp/handler.js";
import type { Env } from "../worker/src/env.js";

const emptyCtx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as ExecutionContext;

describe("mcp handler — stateless streamable HTTP", () => {
  it("GET /mcp returns 405 (no idle SSE stream)", async () => {
    const req = new Request("https://freeagent-mcp.test/mcp", {
      method: "GET",
      headers: { Accept: "text/event-stream", Authorization: "Bearer test" },
    });
    const res = await mcpHandler.fetch(req, {} as Env, emptyCtx);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const body = (await res.json()) as { error: { code: number; message: string } };
    expect(body.error.code).toBe(-32000);
    expect(body.error.message).toBe("Method not allowed.");
  });

  it("DELETE /mcp returns 405", async () => {
    const req = new Request("https://freeagent-mcp.test/mcp", {
      method: "DELETE",
      headers: { Authorization: "Bearer test" },
    });
    const res = await mcpHandler.fetch(req, {} as Env, emptyCtx);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST");
  });
});