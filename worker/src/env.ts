/**
 * Bindings exposed on the Worker's `env` object. All non-public values are
 * Wrangler secrets (set via `wrangler secret put`); the public host is a
 * `[vars]` entry in wrangler.toml.
 */
export interface Env {
  /**
   * KV namespace REQUIRED by @cloudflare/workers-oauth-provider. Holds
   * issued access tokens, refresh tokens, registered clients, PKCE state.
   * The library expects exactly this binding name.
   */
  OAUTH_KV: KVNamespace;

  /**
   * KV namespace holding the SINGLE upstream FreeAgent token tuple (access
   * + refresh + expiry). Read on every MCP request; refreshed by the
   * in-isolate mutex in core/client.ts. Separate from OAUTH_KV by concern.
   */
  FREEAGENT_KV: KVNamespace;

  /**
   * DEDICATED KV namespace for TRANSIENT staged receipt bytes (presigned
   * upload). Kept SEPARATE from FREEAGENT_KV so an external-write path can never
   * touch the FreeAgent credential tuple (security review M-2). Keys are
   * `receipt:<32-hex-token>`; values are the raw file bytes with a ~15 min
   * expirationTtl. When unset, the receipt-upload tools are not registered.
   */
  RECEIPT_KV?: KVNamespace;

  /** Set via wrangler secret put. FreeAgent OAuth app identifier. */
  FREEAGENT_CLIENT_ID: string;
  /** Set via wrangler secret put. FreeAgent OAuth app secret. */
  FREEAGENT_CLIENT_SECRET: string;
  /**
   * Set via wrangler secret put. Pre-shared admin secret. Required as the
   * `admin` query parameter on /authorize before any auth code is issued.
   * Whoever knows ADMIN_SECRET can attach a new OAuth client; without it,
   * the consent flow refuses to complete.
   */
  ADMIN_SECRET: string;
  /** Set via wrangler secret put. HMAC key for the inner FreeAgent CSRF state. */
  STATE_SIGNING_SECRET: string;

  /**
   * DEDICATED HMAC key for signing receipt-upload capability URLs. Set via
   * `wrangler secret put UPLOAD_SIGNING_SECRET`. MUST be distinct from
   * STATE_SIGNING_SECRET (security review H-1: a shared key makes the two
   * protocols' signed messages interchangeable → bidirectional forgery). When
   * unset, the receipt-upload tools are not registered. Never logged.
   */
  UPLOAD_SIGNING_SECRET?: string;

  /** Public origin of this worker, e.g. "freeagent-mcp.example.com". */
  WORKER_PUBLIC_HOST: string;

  /**
   * Resend API key for the audit email (ADR-070 §5). Set via
   * `wrangler secret put RESEND_API_KEY`, provisioned from 1Password
   * (`op read "op://<vault>/<resend-item>/credential" | wrangler secret put RESEND_API_KEY`
   * — referenced by item ID because the item title contains "/").
   * OPTIONAL — if unset, the audit email is skipped and bookings still work.
   * Never logged.
   */
  RESEND_API_KEY?: string;
  /** Audit email sender, e.g. "budget@example.com". `[vars]` in wrangler.toml. */
  MAIL_FROM?: string;
  /** Audit email recipient(s), comma-separated. `[vars]` in wrangler.toml. */
  MAIL_TO?: string;

  /**
   * Gmail API access (ADR-073 — replaces the retired ADR-072 Apps Script
   * bridge). OAuth client id of the Internal-type app on the example.com
   * Workspace (GCP project; Gmail API enabled). Set via
   * `wrangler secret put GOOGLE_CLIENT_ID`. OPTIONAL — if any of the three
   * GOOGLE_* values is unset, `freeagent_create_expense_from_gmail` is not
   * registered. Never logged.
   */
  GOOGLE_CLIENT_ID?: string;
  /** OAuth client secret for GOOGLE_CLIENT_ID. Set via
   * `wrangler secret put GOOGLE_CLIENT_SECRET`, provisioned from 1Password
   * (`op://<vault>/freeagent-mcp Gmail API`). OPTIONAL — see GOOGLE_CLIENT_ID.
   * Never logged. */
  GOOGLE_CLIENT_SECRET?: string;
  /**
   * `gmail.readonly` refresh token for you@example.com, minted once via the
   * loopback OAuth flow (scripts/mint-gmail-token.sh). Internal-type app: no
   * 7-day testing-mode expiry, but Google may still revoke after ~6 months of
   * inactivity. Regular use of the Gmail expense tool keeps it alive; to
   * re-provision a lapsed token: op document get "freeagent-mcp Gmail refresh
   * token" --vault Dev | npx wrangler secret put GOOGLE_REFRESH_TOKEN (or
   * re-run mint-gmail-token.sh). Revocable at myaccount.google.com/permissions.
   * Set via `wrangler secret put GOOGLE_REFRESH_TOKEN`; canonical copy is the
   * 1Password Dev-vault DOCUMENT "freeagent-mcp Gmail refresh token" (a
   * document, not an item field, so the mint script never places the value in
   * ps-visible argv). OPTIONAL — see GOOGLE_CLIENT_ID. Never logged.
   */
  GOOGLE_REFRESH_TOKEN?: string;
  /**
   * Name of the Gmail label that AUTHORIZES a message's attachment to be
   * served (fail-closed check in gmailApiClient.ts). `[vars]` in wrangler.toml;
   * defaults to "Receipts" when unset. Not a secret.
   */
  GMAIL_RECEIPTS_LABEL?: string;

  /**
   * Workers Rate Limiting binding. Used to gate POST /oauth/register
   * against DCR flood. Configured in wrangler.toml `[[unsafe.bindings]]`.
   */
  DCR_RATELIMIT: { limit: (opts: { key: string }) => Promise<{ success: boolean }> };

  /**
   * Workers Rate Limiting binding gating the unauthenticated-by-signature
   * PUT /receipt-upload endpoint (security review L-1). Keyed by client IP.
   * Configured in wrangler.toml `[[unsafe.bindings]]`.
   */
  RECEIPT_UPLOAD_RATELIMIT: { limit: (opts: { key: string }) => Promise<{ success: boolean }> };
}
