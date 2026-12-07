import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";

import type { FreeAgentContext } from "../core/context.js";
import { buildAuthorizeURL, exchangeCodeForTokens } from "../core/freeagentAuth.js";
import type { StoredTokens } from "../core/tokenStore.js";

const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 9876;
const LISTENER_TIMEOUT_MS = 5 * 60 * 1000;

const SUCCESS_PAGE = `<!doctype html>
<html><body style="font-family: -apple-system, sans-serif; padding: 40px; text-align: center;">
<h1 style="color: #22c55e;">✓ Authorization Successful</h1>
<p>You can close this window and return to your terminal / Claude Code session.</p>
<p style="color: #666; font-size: 14px;">freeagent-mcp has stored your tokens in the macOS Keychain.</p>
</body></html>`;

function renderErrorPage(message: string): string {
  const safe = message.replace(/[<>&"]/g, (c) =>
    ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" }[c] ?? c),
  );
  return `<!doctype html>
<html><body style="font-family: -apple-system, sans-serif; padding: 40px; text-align: center;">
<h1 style="color: #dc2626;">Authorization Failed</h1>
<p>${safe}</p>
<p style="color: #666; font-size: 14px;">You can close this window.</p>
</body></html>`;
}

function openInBrowser(url: string): void {
  spawn("open", [url], { stdio: "ignore", detached: true }).unref();
}

interface CapturedCode {
  code: string;
  state: string;
}

function captureAuthCode(expectedState: string, ctx: FreeAgentContext): Promise<CapturedCode> {
  return new Promise<CapturedCode>((resolve, reject) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? "/", `http://${CALLBACK_HOST}:${CALLBACK_PORT}`);
      if (url.pathname !== "/callback") {
        res.statusCode = 404;
        res.end("Not found");
        return;
      }

      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const errParam = url.searchParams.get("error");

      const fail = (status: number, msg: string, err: Error): void => {
        res.statusCode = status;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(renderErrorPage(msg));
        cleanup();
        reject(err);
      };

      if (errParam) return fail(400, `FreeAgent returned: ${errParam}`, new Error(`OAuth error: ${errParam}`));
      if (!code) return fail(400, "Missing authorization code in callback.", new Error("Missing authorization code"));
      if (!state || state !== expectedState)
        return fail(400, "State parameter mismatch — possible CSRF attempt.", new Error("State parameter mismatch"));

      res.statusCode = 200;
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(SUCCESS_PAGE);
      cleanup();
      resolve({ code, state });
    });

    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`OAuth callback timed out after ${LISTENER_TIMEOUT_MS / 1000}s`));
    }, LISTENER_TIMEOUT_MS);

    function cleanup(): void {
      clearTimeout(timeout);
      server.close(() => {
        /* noop */
      });
    }

    server.on("error", (err) => {
      cleanup();
      reject(err);
    });

    server.listen(CALLBACK_PORT, CALLBACK_HOST, () => {
      ctx.logger.info(`OAuth callback listener bound to ${CALLBACK_HOST}:${CALLBACK_PORT}`);
    });
  });
}

export async function runAuthorizeFlow(ctx: FreeAgentContext): Promise<StoredTokens> {
  const state = randomBytes(16).toString("hex");
  const authUrl = buildAuthorizeURL(ctx.oauthConfig, state);

  ctx.logger.info("Opening FreeAgent authorization page in browser...");
  openInBrowser(authUrl);
  ctx.logger.info(`If the browser did not open, visit: ${authUrl}`);

  const { code } = await captureAuthCode(state, ctx);
  ctx.logger.info("Authorization code received; exchanging for tokens...");

  const tokens = await exchangeCodeForTokens(ctx.oauthConfig, code);
  await ctx.tokenStore.saveTokens(tokens);
  ctx.logger.info(
    `Tokens saved (${ctx.tokenStore.describe()}). Access token expires ${tokens.expiresAt.toISOString()}.`,
  );
  return tokens;
}
