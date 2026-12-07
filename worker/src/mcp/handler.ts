import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import type { Env } from "../env.js";
import { buildContext, freeagentCallbackURL } from "../buildContext.js";
import {
  buildToolRegistry,
  describeTools,
  invokeToolAsMcpResult,
} from "../../../src/core/toolRegistry.js";
import { freeagentStatus } from "../../../src/core/tools/lifecycle.js";
import type { ExpenseAuditData } from "../../../src/core/auditEmail.js";
import { sendExpenseAuditEmail } from "../audit/resend.js";
import { gmailApiSource } from "../gmail/gmailApiClient.js";
import { presignedUploadSource } from "../receipts/uploadSource.js";

/** Tools whose successful result should trigger an audit email. */
const CREATE_TOOLS = new Set([
  "freeagent_create_expense",
  "freeagent_create_expense_from_url",
  "freeagent_create_expense_from_gmail",
  "freeagent_create_expense_from_upload",
]);

/**
 * POST /mcp — the OAuth-protected MCP endpoint.
 *
 * The library validates the issued bearer BEFORE we are called. If we are
 * invoked, the token is valid; `ctx.props` carries whatever was passed to
 * completeAuthorization() (currently `{ tenant: "david" }`).
 *
 * We rebuild the FreeAgentContext per request (cheap — KV binding lookup +
 * env destructuring) so the in-isolate auth mutex still serializes refresh
 * correctly across concurrent requests within an isolate.
 *
 * Stateless mode (sessionIdGenerator: undefined) + JSON response mode
 * (enableJsonResponse: true) means one POST = one JSON response. No SSE,
 * no per-session state. Each request is independent.
 */
/** Stateless JSON-response mode has no server-initiated SSE stream (MCP HTTP spec). */
function methodNotAllowedResponse(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    }),
    {
      status: 405,
      headers: {
        "Content-Type": "application/json",
        Allow: "POST",
      },
    },
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Clients (Claude Code, Cloudflare MCP Portal) probe GET /mcp with
    // Accept: text/event-stream. In stateless + enableJsonResponse mode we offer
    // no standalone SSE stream; the SDK would return 200 with an idle stream that
    // never closes, which Workers cancels as scriptThrewException and the client
    // reconnects in a tight loop. Fail fast with 405 per the MCP examples.
    if (request.method === "GET" || request.method === "DELETE") {
      return methodNotAllowedResponse();
    }

    // `ctx.props` is injected by workers-oauth-provider when the route is
    // entered via a valid bearer. Not used here directly (single-tenant)
    // but available for future per-client behavior.
    // const props = (ctx as ExecutionContext & { props?: unknown }).props;

    const fa = buildContext(env);

    const tools = buildToolRegistry(fa, async () => {
      // On the worker, `freeagent_authorize` returns the URL to visit in a
      // browser. The /authorize URL requires the admin secret which only
      // the operator has — the model cannot complete this on its own.
      const status = await freeagentStatus(fa);
      return {
        message:
          "Visit the authorize URL in a browser to (re-)authorize the FreeAgent connection. " +
          "You will need the admin secret — append ?admin=<ADMIN_SECRET> AFTER the OAuth parameters " +
          "added by your MCP client. This MCP server is single-tenant; only the operator can attach a new client.",
        oauth_flow:
          "Your MCP client (Cowork, Claude Code, etc.) initiates the OAuth dance automatically when /mcp returns 401. " +
          "When your browser lands on /authorize, manually append &admin=<ADMIN_SECRET> before clicking Approve.",
        freeagent_callback_url: freeagentCallbackURL(env),
        current_status: status,
      };
    }, {
      canWrite: true,
      gmailAttachmentSource: gmailApiSource(env),
      uploadedReceiptSource: presignedUploadSource(env),
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    const server = new Server(
      { name: "freeagent-mcp", version: "0.3.0" },
      { capabilities: { tools: {} } },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: describeTools(tools),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: rawArgs } = req.params;
      const result = await invokeToolAsMcpResult(tools, name, rawArgs, fa.logger);

      // Fire-and-forget audit email on a SUCCESSFUL create (ADR-070 §5).
      // Wrapped so it can NEVER throw into / delay / alter the tool response —
      // a failed email must not risk a client retry (double-create). waitUntil
      // lets it finish after the response is returned.
      if (CREATE_TOOLS.has(name) && !result.isError) {
        try {
          const raw = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
          if (raw.created === true) {
            const args = (rawArgs ?? {}) as Record<string, unknown>;
            const data: ExpenseAuditData = {
              tool: name,
              url: String(raw.url ?? ""),
              id: String(raw.id ?? ""),
              dated_on: String(raw.dated_on ?? args.dated_on ?? ""),
              gross_value: String(raw.gross_value ?? args.gross_value ?? ""),
              sales_tax_rate: (raw.sales_tax_rate ?? args.sales_tax_rate ?? null) as string | null,
              sales_tax_value: (raw.sales_tax_value ?? null) as string | null,
              category: String(raw.category ?? args.category ?? ""),
              description: String(raw.description ?? args.description ?? ""),
              receipt_reference: args.receipt_reference != null ? String(args.receipt_reference) : undefined,
              attachment_present: Boolean(raw.attachment_present),
              attachment_source_url:
                raw.attachment_source_url != null ? String(raw.attachment_source_url) : undefined,
              currency: args.currency != null ? String(args.currency) : undefined,
            };
            ctx.waitUntil(sendExpenseAuditEmail(env, data));
          }
        } catch {
          /* never let audit handling affect the tool response */
        }
      }

      return result;
    });

    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
