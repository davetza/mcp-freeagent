#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import type { FreeAgentConfig } from "../core/config.js";
import type { FreeAgentContext } from "../core/context.js";
import { buildToolRegistry, describeTools, invokeToolAsMcpResult } from "../core/toolRegistry.js";
import { freeagentStatus } from "../core/tools/lifecycle.js";

import { KeychainTokenStore } from "./keychainStore.js";
import { stderrLogger } from "./log.js";
import { runAuthorizeFlow } from "./oauthCli.js";

// ============================================================
// Configuration
// ============================================================

const LOCAL_REDIRECT_URI = "http://localhost:9876/callback";

/**
 * Read OAuth client credentials from the environment.
 *
 * Both must be provided. The canonical place to set them is your shell rc
 * (`export FREEAGENT_CLIENT_ID=...`) — they are not secrets in the public
 * sense (RFC 8252 native-app pattern) but the FreeAgent OAuth app must have
 * `http://localhost:9876/callback` registered as a redirect URI for this
 * flow to succeed.
 */
function loadConfig(): FreeAgentConfig {
  const clientId = process.env.FREEAGENT_CLIENT_ID;
  const clientSecret = process.env.FREEAGENT_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    process.stderr.write(
      "ERROR: FREEAGENT_CLIENT_ID and FREEAGENT_CLIENT_SECRET environment variables must be set.\n" +
        "Register a FreeAgent OAuth app at https://dev.freeagent.com/apps with redirect URI\n" +
        `  ${LOCAL_REDIRECT_URI}\n` +
        "then export the credentials before running.\n",
    );
    process.exit(2);
  }
  return { clientId, clientSecret, redirectUri: LOCAL_REDIRECT_URI };
}

function buildContext(): FreeAgentContext {
  return {
    tokenStore: new KeychainTokenStore(),
    oauthConfig: loadConfig(),
    logger: stderrLogger,
  };
}

// ============================================================
// CLI subcommand: `node dist/local/index.js authorize | status | help`
// ============================================================

async function maybeRunCli(): Promise<boolean> {
  const sub = process.argv[2];
  if (!sub) return false;

  const ctx = buildContext();

  if (sub === "authorize") {
    try {
      const tokens = await runAuthorizeFlow(ctx);
      process.stderr.write(
        `\n✓ Authorization complete. Access token expires ${tokens.expiresAt.toISOString()}.\n`,
      );
      process.exit(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`\n✗ Authorization failed: ${msg}\n`);
      process.exit(1);
    }
  }

  if (sub === "status") {
    const status = await freeagentStatus(ctx);
    process.stdout.write(JSON.stringify(status, null, 2) + "\n");
    process.exit(0);
  }

  if (sub === "--help" || sub === "-h" || sub === "help") {
    process.stdout.write(
      `freeagent-mcp (local stdio)\n\n` +
        `Usage:\n` +
        `  freeagent-mcp authorize    Run OAuth bootstrap and store tokens in macOS Keychain\n` +
        `  freeagent-mcp status       Print token status as JSON\n` +
        `  freeagent-mcp              Start MCP stdio server (used by Claude Code)\n\n` +
        `Required environment:\n` +
        `  FREEAGENT_CLIENT_ID, FREEAGENT_CLIENT_SECRET\n`,
    );
    process.exit(0);
  }

  process.stderr.write(`Unknown subcommand: ${sub}\n`);
  process.exit(2);
}

// ============================================================
// MCP server
// ============================================================

async function startMcpServer(): Promise<void> {
  const ctx = buildContext();

  const tools = buildToolRegistry(ctx, async () => {
    const tokens = await runAuthorizeFlow(ctx);
    return {
      success: true,
      message: `FreeAgent authorization completed. Tokens stored in ${ctx.tokenStore.describe()}.`,
      expires_at: tokens.expiresAt.toISOString(),
    };
  }, { canWrite: true }); // local stdio is single-user/trusted

  const server = new Server(
    { name: "freeagent-mcp", version: "0.3.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: describeTools(tools),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    return invokeToolAsMcpResult(tools, name, rawArgs, ctx.logger);
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  ctx.logger.info("freeagent-mcp (local stdio) connected");
}

// ============================================================
// Entry
// ============================================================

(async () => {
  const handled = await maybeRunCli();
  if (handled) return;
  await startMcpServer();
})().catch((err) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
