# mcp-freeagent

> I built this for myself and I run it every day. The code is here as a reference. Hostnames, IDs and email addresses are placeholders, so set your own before you deploy.

MCP server wrapping the [FreeAgent](https://www.freeagent.com/) v2 REST API. Primarily read-only; validated write tools (`freeagent_create_expense`, `freeagent_create_expense_from_url`, `freeagent_create_expense_from_gmail`, `freeagent_update_bank_transaction_explanation`, and the receipt-upload tools) are gated by the `canWrite` capability flag.

**v0.3.0** — Cloudflare Worker deployment is now an **OAuth 2.1 protected MCP server** per the [MCP authorization spec](https://modelcontextprotocol.io/specification/draft/basic/authorization). Static bearer auth has been **removed**.

| | Local stdio | Cloudflare Worker |
|---|---|---|
| **Use case** | Claude Code on this Mac | Cowork, claude.ai connectors, mobile, anywhere remote |
| **Transport** | MCP stdio | MCP Streamable HTTP (`POST /mcp`, JSON response mode) |
| **MCP auth** | implicit (stdio) | **OAuth 2.1** (DCR + PKCE-S256 + rotating refresh) |
| **FreeAgent token storage** | macOS Keychain | Cloudflare KV (`FREEAGENT_KV`) |
| **OAuth state / clients / tokens** | n/a | Cloudflare KV (`OAUTH_KV`) |
| **Identity gate** | OS-level (only your processes can read stdio) | Pre-shared `ADMIN_SECRET` on `/authorize` |
| **Entry** | `dist/local/index.js` | `worker/src/index.ts` via Wrangler |

## Architecture

```
                          ┌─ /.well-known/oauth-authorization-server  (RFC 8414, library)
                          ├─ /.well-known/oauth-protected-resource    (RFC 9728, library)
                          ├─ /oauth/register   (RFC 7591 DCR, library)
                          ├─ /oauth/token      (token issuance + rotation, library)
Client (Cowork etc.) ──▶  ├─ /authorize        (consent UI, admin-gated — app code)
                          ├─ /oauth/freeagent/callback  (inner FreeAgent OAuth, app code)
                          └─ /mcp              (apiHandler — only entered with valid token)
                                                │
                                                ▼
                                  worker's FreeAgentContext
                                  reads FREEAGENT_KV → calls FreeAgent v2 API
```

Built on [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) v0.7.0 (pinned exact, not `^`). The library owns the OAuth machinery; the app owns the admin-gated consent screen + the inner FreeAgent OAuth dance.

### Security posture (v0.3)

- **OAuth 2.1 + PKCE-S256 required** — `allowPlainPKCE: false`. The metadata document advertises only S256 in `code_challenge_methods_supported`.
- **Refresh tokens auto-rotate** via the library's two-token sliding window. Stolen access tokens expire in 1h; stolen refresh tokens become invalid on next legitimate use.
- **`/authorize` admin gate** — `?admin=<ADMIN_SECRET>` constant-time-compared. Without the secret, the consent flow renders a static instruction page and never calls `completeAuthorization()`. Missing and wrong are indistinguishable to avoid prefix oracles.
- **Top-level response headers on every endpoint** — `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. Auth pages add `Cache-Control: no-store`, `X-Frame-Options: DENY`, and CSP `script-src 'none'; frame-ancestors 'none'`.
- **Static bearer auth deleted** — there is no `Authorization: Bearer <static>` path. The only auth surface is OAuth-issued tokens that came through `/authorize` consent. The `freeagent-mcp.davetza.workers.dev` back-door URL is also disabled (`workers_dev = false`).
- **Path traversal contained** — `freeagent_api_get` rejects `..` segments via Zod schema and the worker resolves the path through `new URL(path, base)` then verifies origin == `api.freeagent.com` and pathname starts with `/v2/` before fetching.
- **Single-tenant** — every issued OAuth client binds to the same upstream FreeAgent token bundle. Multi-user is explicitly out of scope.
- **Read-only by default** — every tool is GET-only except the validated write tools (`freeagent_create_expense*`, the receipt-upload tools, and `freeagent_update_bank_transaction_explanation`). Write tools are only registered when the deployment grants `canWrite: true`; when not, they are absent from the `tools/list` response and the server is provably read-only. Both deployments (local stdio and Worker) currently set `canWrite: true`. (`freeagent_create_expense_from_gmail` additionally requires the Gmail API credentials to be configured — see below — so it is absent on local stdio. The receipt-upload tools likewise need the Worker's upload source.) `freeagent_api_get` is GET-only and explicitly cannot write (see its description). `freeagent_update_bank_transaction_explanation` is registered on both deployments whenever `canWrite` is true.
- **Server-side receipt fetch is SSRF-hardened** — `freeagent_create_expense_from_url` fetches the receipt inside the Worker, not the model. The fetch is restricted to an explicit hostname allowlist (`pay.stripe.com`, `invoice.stripe.com`, `dashboard.stripe.com` — Stripe "Download receipt" links start here then 303 to `files.stripe.com` — plus the signed S3 redirect target), https-only, IP-literal hostnames rejected outright, redirect destinations re-validated on every hop (up to 5), body size-capped at 5 MB, and magic-byte checked before the file is accepted. If any check fails, no fetch proceeds further and no expense is created.
- **Gmail API attachment fetch (ADR-073; replaces the retired ADR-072 Apps Script bridge)** — `freeagent_create_expense_from_gmail` covers receipts that arrive as an email *attachment* with no downloadable link (e.g. Cloudflare's invoice). The Worker fetches the bytes directly from the Gmail REST API using a `gmail.readonly` refresh token (Internal-type OAuth app on the example.com Workspace — no public inbound endpoint of any kind, revocable in one click at myaccount.google.com/permissions), and the model only ever passes a Gmail message id. **Authorization is a Gmail label**, enforced fail-closed in `worker/src/gmail/gmailApiClient.ts`: a message's attachment is served only if the message carries the `Receipts` label (`GMAIL_RECEIPTS_LABEL` var). The label is granted per-message in Gmail (by David, a Gmail filter, or the agent via the Gmail MCP's label tools) — no sender allowlist, no per-vendor config anywhere. The returned bytes are still magic-byte + 5 MB validated (`buildAttachmentFromBytes`) before anything is attached, and the allowed-type filter applies on **both** selection branches, including `attachment_filename` (the old bridge's hint branch bypassed it — 2026-08-02 audit finding). The retired Apps Script bridge's `/exec` deployment must remain **archived**; ADR-073 records why.
- **Tokens encrypted at rest** — `props` (which carry the upstream FreeAgent context) are AES-encrypted by the library with the issued access token as key material. Storage compromise alone doesn't yield plaintext.

## Project layout

```
freeagent-mcp/
├── src/
│   ├── core/                         # Transport-agnostic; used by BOTH deployments.
│   │   ├── client.ts                 #   apiGet + apiSend (write) + atomic refresh mutex + 401 retry
│   │   ├── config.ts                 #   FreeAgentConfig + URL constants
│   │   ├── context.ts                #   FreeAgentContext bundle
│   │   ├── dates.ts                  #   UK tax-year helpers
│   │   ├── freeagentAuth.ts          #   Token exchange + refresh + authorize URL
│   │   ├── log.ts                    #   Logger interface
│   │   ├── paginate.ts               #   per_page=100 + caps + truncation flag
│   │   ├── schemas.ts                #   Zod schemas
│   │   ├── tokenStore.ts             #   TokenStore interface
│   │   ├── toolRegistry.ts           #   buildToolRegistry(ctx, authorizeHandler)
│   │   └── tools/                    #   The 14 tool handlers (11 read + 3 write; the gmail write tool is conditional)
│   └── local/                        # Local stdio deployment
│       ├── index.ts                  #   Entry: MCP stdio + CLI (authorize | status | help)
│       ├── keychainStore.ts          #   TokenStore impl backed by @napi-rs/keyring
│       ├── log.ts                    #   stderr logger
│       └── oauthCli.ts               #   Browser-open + 127.0.0.1:9876 callback
└── worker/                           # Cloudflare Worker — OAuth-protected MCP
    ├── wrangler.toml
    ├── tsconfig.json
    └── src/
        ├── index.ts                  #   Composition root: new OAuthProvider({...})
        ├── env.ts                    #   Env type (bindings + secrets)
        ├── buildContext.ts           #   Per-request FreeAgentContext factory
        ├── html.ts                   #   Generic HTML response helpers
        ├── log.ts                    #   console.log logger
        ├── upstream/
        │   ├── kvStore.ts            #   TokenStore impl backed by FREEAGENT_KV
        │   └── signedState.ts        #   HMAC-signed CSRF state for inner FreeAgent OAuth
        ├── oauth/
        │   ├── authorize.ts          #   defaultHandler: routes /authorize + /oauth/freeagent/callback + /
        │   ├── adminGate.ts          #   constant-time admin secret check + URL log redaction
        │   ├── consent.ts            #   HTML pages: admin-required + consent
        │   └── freeagentCallback.ts  #   Inner FreeAgent OAuth callback handler
        └── mcp/
            └── handler.ts            #   apiHandler: MCP transport + tool dispatch
```

## Wiring the worker into Cowork / claude.ai

The OAuth-protected MCP works with **any client that implements the MCP authorization spec**, including Cowork, claude.ai connectors, mobile apps, and Claude Code's HTTP MCP transport. The same URL works for all of them.

### One-time per-client setup

In Cowork team settings (or claude.ai → Settings → Connectors → Add custom integration):
- **URL**: `https://freeagent-mcp.example.com/mcp`
- **Auth**: leave the OAuth Client ID / Secret blank — the connector will perform Dynamic Client Registration automatically.

On first connect, the client will:
1. Discover `/.well-known/oauth-authorization-server`.
2. Register itself via `/oauth/register` (RFC 7591). The new `client_id` is recorded in `OAUTH_KV`.
3. Redirect your browser to `/authorize?response_type=code&client_id=...&code_challenge=...&...`.
4. **Your browser lands on the "admin secret required" page.** Manually append `&admin=<ADMIN_SECRET>` to the URL bar and reload.
5. You'll see the consent screen showing the requesting client. Click **Approve**.
6. The worker calls `completeAuthorization()`, redirects back to the client with an auth code.
7. The client exchanges the code at `/oauth/token` for an access token + refresh token.
8. Client now calls `/mcp` with `Authorization: Bearer <issued_token>`. Library validates it and routes to `mcp/handler.ts`.

### Retrieving the admin secret

```bash
cat ~/.cloudflare/freeagent-mcp-admin.txt
```

The bearer-token file from v0.2 (`~/.cloudflare/freeagent-mcp-bearer.txt`) is no longer used and has been deleted.

## Local stdio deployment (unchanged)

```bash
cd /path/to/freeagent-mcp
npm install
npm run build

set -a; source ~/.cloudflare/freeagent-mcp.env; set +a   # FREEAGENT_CLIENT_ID + SECRET
node dist/local/index.js authorize
```

Tokens land in Keychain under `com.example.freeagent-mcp`. Wire into Claude Code:

```bash
claude mcp add freeagent --env FREEAGENT_CLIENT_ID=... --env FREEAGENT_CLIENT_SECRET=... -- \
  node /path/to/freeagent-mcp/dist/local/index.js
```

> **Note**: there is also a remote-via-OAuth path for Claude Code: `claude mcp add --transport http freeagent https://freeagent-mcp.example.com/mcp`. Claude Code will detect the 401 and initiate the OAuth dance on first use. You'll need to add `&admin=<ADMIN_SECRET>` to the `/authorize` URL when your browser lands on it.

## Audit email

After every successful `freeagent_create_expense`, `freeagent_create_expense_from_url`, or `freeagent_create_expense_from_gmail` the Worker sends a plain-English audit email via Resend (`worker/src/audit/resend.ts`). The send is handed to `ctx.waitUntil()` so it is **fire-and-forget**: a slow or failed email cannot block, fail, or delay the booking response, and it can never trigger a client retry (which would risk a double-create). This means the audit email works from anywhere the Worker is reachable -- including mobile with the Mac off.

- If `RESEND_API_KEY` is unset or `MAIL_TO` is empty, the email is skipped with a log warning and the booking still succeeds.
- The email builder (`src/core/auditEmail.ts`) is transport-agnostic and side-effect-free (testable independently).
- All dynamic values (description, references) are HTML-escaped before entering the email body.

## Deployment runbook (Worker)

### First-time setup

```bash
cd worker
export CLOUDFLARE_API_TOKEN=$(jq -r '.api_token' ~/.cloudflare/config.json)
export CLOUDFLARE_ACCOUNT_ID=$(jq -r '.account_id' ~/.cloudflare/config.json)

# KV namespaces
npx wrangler kv namespace create OAUTH_KV          # paste id into wrangler.toml
npx wrangler kv namespace create FREEAGENT_KV      # paste id into wrangler.toml

# Secrets
npx wrangler secret put FREEAGENT_CLIENT_ID
npx wrangler secret put FREEAGENT_CLIENT_SECRET
npx wrangler secret put ADMIN_SECRET                # `openssl rand -hex 32`; save to ~/.cloudflare/
npx wrangler secret put STATE_SIGNING_SECRET        # `openssl rand -hex 32`
# audit email — item "Resend API Key (Finance / Budget App)" in Dev; referenced by item ID
# because the title contains "/" (collides with op:// path separators).
op read "op://<vault>/<resend-item>/credential" | npx wrangler secret put RESEND_API_KEY

# Gmail API access (ADR-073) — OPTIONAL; all three required to register
# freeagent_create_expense_from_gmail. One-time setup: GCP project with the
# Gmail API enabled, an INTERNAL-type OAuth consent screen (Workspace-only —
# no Google verification, refresh tokens do not expire), and a Desktop-app
# OAuth client. Then mint the gmail.readonly refresh token with
# scripts/mint-gmail-token.sh, which stores everything in the 1Password item
# "freeagent-mcp Gmail API" (Dev vault) and injects the Worker secrets without
# ever echoing a value.
op read "op://<vault>/freeagent-mcp Gmail API/client_id"      | npx wrangler secret put GOOGLE_CLIENT_ID
op read "op://<vault>/freeagent-mcp Gmail API/client_secret"  | npx wrangler secret put GOOGLE_CLIENT_SECRET
# refresh token is a Dev-vault DOCUMENT (not an item field — keeps the value
# out of ps-visible argv during the mint; see scripts/mint-gmail-token.sh):
op document get "freeagent-mcp Gmail refresh token" --vault Dev | npx wrangler secret put GOOGLE_REFRESH_TOKEN

# [vars] in wrangler.toml (non-secret, already set):
#   MAIL_FROM = "budget@example.com"
#   MAIL_TO   = "you@example.com"
#   GMAIL_RECEIPTS_LABEL = "Receipts"   # the label that authorizes a message (ADR-073)

# Deploy
npx wrangler deploy
```

### Regular updates

```bash
cd worker && npx wrangler deploy
```

### Rotating ADMIN_SECRET

If the admin secret is suspected leaked (e.g. someone could have seen the URL during a screen share):

```bash
NEW=$(openssl rand -hex 32)
echo "$NEW" > ~/.cloudflare/freeagent-mcp-admin.txt
chmod 600 ~/.cloudflare/freeagent-mcp-admin.txt
printf '%s' "$NEW" | npx wrangler secret put ADMIN_SECRET
unset NEW
# No deploy required — secrets are read at request time.
```

Existing OAuth tokens already issued to clients are unaffected; only the ability to attach new OAuth clients changes.

### Rotating STATE_SIGNING_SECRET

Invalidates any in-flight inner FreeAgent OAuth callbacks (max 10 min). The user-facing tokens are NOT affected; this secret only signs the brief CSRF state during the inner FreeAgent OAuth dance.

```bash
NEW=$(openssl rand -hex 32)
printf '%s' "$NEW" | npx wrangler secret put STATE_SIGNING_SECRET
unset NEW
```

### Revoking ALL issued OAuth clients (panic button)

Issued client refresh tokens have a **365-day TTL** (raised from 30d). They rotate on each use, but a leaked-but-unused one is valid for up to a year — so after any suspected token exposure, wiping `OAUTH_KV` is the only prompt mitigation.

```bash
# Wipe the OAUTH_KV namespace — invalidates all issued tokens and registered clients.
# Inner FreeAgent token in FREEAGENT_KV is NOT touched.
export CLOUDFLARE_API_TOKEN=$(jq -r '.api_token' ~/.cloudflare/config.json)
export CLOUDFLARE_ACCOUNT_ID=$(jq -r '.account_id' ~/.cloudflare/config.json)
npx wrangler kv key list --namespace-id=<YOUR_KV_NAMESPACE_ID> | \
  jq -r '.[].name' | \
  xargs -I {} npx wrangler kv key delete --namespace-id=<YOUR_KV_NAMESPACE_ID> "{}"
```

All clients will need to re-authorize. The upstream FreeAgent connection survives.

### Revoking the upstream FreeAgent connection (re-authorize FreeAgent itself)

```bash
npx wrangler kv key delete --namespace-id=<YOUR_KV_NAMESPACE_ID> 'freeagent:tokens'
# Then visit https://freeagent-mcp.example.com/authorize?admin=<secret>
# inside a real OAuth flow OR re-run the inner FreeAgent OAuth manually.
```

## Tool surface

| Tool | What it does | Defaults |
|---|---|---|
| `freeagent_status` | Token status (does not refresh). | — |
| `freeagent_authorize` | On worker: returns the OAuth + admin-gate instructions. On local: runs the flow inline. | — |
| `freeagent_get_company` | Company profile. | — |
| `freeagent_list_bank_accounts` | All bank accounts + balances. | — |
| `freeagent_list_bank_transactions` | Transactions for one bank account. | Last 90 days, max 500 rows |
| `freeagent_list_invoices` | Invoices by view. | `view=open_or_overdue`, max 500 rows |
| `freeagent_list_expenses` | Expense entries. | Since UK tax-year start, max 500 rows |
| `freeagent_list_contacts` | Clients + suppliers. | `view=all`, max 500 rows |
| `freeagent_list_projects` | Projects by view or contact. | `view=active`, max 500 rows |
| `freeagent_get_profit_and_loss` | P&L with category breakdowns. | Since UK tax-year start through today |
| `freeagent_api_get` | Escape hatch: any GET path. GET-only — cannot write. | Read-only |
| `freeagent_update_bank_transaction_explanation` | **Write.** Update an existing bank transaction explanation (PUT /v2/bank_transaction_explanations/:id). Recode `category`, optionally set `description` and `marked_for_review`. GETs first and returns before/after. Gated by `canWrite`. See notes below. | Requires: `explanation`, plus at least one of `category`, `description`, `marked_for_review` |
| `freeagent_create_expense` | **Write.** Create an out-of-pocket expense (POST /v2/expenses). Gated by the `canWrite` capability flag. See write-safety notes below. | Requires: `user`, `category`, `dated_on`, `gross_value` |
| `freeagent_create_expense_from_url` | **Write.** Like `freeagent_create_expense`, but the receipt is fetched server-side from a URL instead of passed as bytes. SSRF-hardened: https-only, allowlisted hosts, per-hop redirect re-validation, ≤5 MB, magic-byte checked. Fails closed -- no expense created if the fetch fails. | Requires: same expense fields as above, plus `attachment_url` (https, allowlisted) |
| `freeagent_create_expense_from_gmail` | **Write.** Like `freeagent_create_expense`, but the receipt is a Gmail *attachment* with no link (e.g. Cloudflare's invoice). The Worker fetches the bytes server-side via the Gmail API (ADR-073); the model passes only `gmail_message_id`. The message must carry the `Receipts` Gmail label (fail-closed). Magic-byte + ≤5 MB validated. Fails closed. Only registered when the three `GOOGLE_*` secrets are set (absent on local stdio). | Requires: same expense fields, plus `gmail_message_id` (optional `attachment_filename`) |

### freeagent_create_expense -- inputs and write-safety

**Required inputs:**

| Field | Type | Notes |
|---|---|---|
| `user` | Full FreeAgent URL | e.g. `https://api.freeagent.com/v2/users/123456` — use `freeagent_api_get /users/me` to discover. |
| `category` | Full FreeAgent URL | e.g. `https://api.freeagent.com/v2/categories/269` — use `freeagent_api_get /categories` to list. |
| `dated_on` | YYYY-MM-DD | Date the expense was incurred. |
| `gross_value` | Signed decimal string | **Negative = purchase / money owed to claimant** (e.g. `"-180.0"`). Positive = refund. No auto-negation. |

**Optional inputs:**

| Field | Type | Notes |
|---|---|---|
| `currency` | ISO 4217 string | Defaults to company currency if omitted. |
| `description` | string ≤2000 chars | Free-text. Including the receipt reference here aids traceability. |
| `receipt_reference` | string ≤255 chars | Supplier invoice/receipt ref. Primary duplicate-detection key. |
| `sales_tax_rate` | Unsigned decimal string | VAT percent (e.g. `"20.0"`). **Omit by default** — omitting lets FreeAgent apply the company VAT scheme, which is the Flat-Rate-Scheme-safe behaviour. Set only when explicitly reclaiming input VAT. |
| `sales_tax_value` | Signed decimal string | Explicit VAT amount (same sign as `gross_value`). Mutually exclusive with `sales_tax_rate` / `manual_sales_tax_amount`. |
| `manual_sales_tax_amount` | Signed decimal string | Manual VAT in native currency (for foreign-currency receipts). Mutually exclusive with the other two VAT fields. |
| `sales_tax_status` | `TAXABLE` \| `EXEMPT` \| `OUT_OF_SCOPE` | VAT status of the purchase. |
| `project` | Full FreeAgent URL | Rebill the expense to a project. |
| `attachment` | Object | Receipt file inline (base64, ≤5 MB decoded). Fields: `data` (base64 string, no `data:` prefix), `file_name`, `content_type` (`image/png` \| `image/jpeg` \| `image/gif` \| `application/x-pdf`; `application/pdf` is auto-normalised), optional `description`. |

**Returns:** on success, the created expense `url` and `id` plus echo of key fields. On duplicate, returns `{ created: false, duplicate: true, existing_url, matched_on }` instead of creating.

**Write-safety:**
- **Duplicate pre-check first** -- scans ±31 days around `dated_on`. If `receipt_reference` is supplied, matches on that (or a description containing it). Otherwise falls back to `dated_on + gross_value + category` (weaker -- `matched_on` field in the response says which was used).
- **One-shot, no auto-retry** -- on a 5xx or network error, the tool surfaces the error without retrying (a lost-response 5xx may mean the resource _was_ created; retrying blindly would double-book). Always verify in FreeAgent before manually retrying. The sole exception is a single refresh-and-retry on a 401, which is safe because a 401 is rejected before FreeAgent processes the write.
- **`freeagent_api_get` cannot be used as a write path** -- the escape hatch is GET-only by construction.

### freeagent_create_expense_from_url -- inputs and write-safety

All expense fields are identical to `freeagent_create_expense` (required: `user`, `category`, `dated_on`, `gross_value`; all optional fields available). The attachment is replaced with two URL-specific fields:

| Field | Type | Notes |
|---|---|---|
| `attachment_url` | https URL string | Receipt PDF/image to fetch. Must be on the server's allowlist (Stripe by default). Max 2048 chars. |
| `attachment_filename` | string (optional) | Override the attachment file name. If omitted, derived from the `Content-Disposition` header or URL path. |

**Behaviour:**
- The Worker fetches the receipt before creating the expense. If the fetch fails for any reason (host not on allowlist, non-https, IP literal, too many redirects, > 5 MB, not a PDF/PNG/JPEG/GIF), a `ReceiptFetchError` is thrown and **no expense is created**.
- SSRF controls applied on every redirect hop: protocol must be `https`, hostname must match the allowlist, IP-literal hosts (IPv4 and IPv6) are rejected outright, up to 5 redirect hops followed manually with per-hop re-validation.
- Default allowlist: `pay.stripe.com`, `invoice.stripe.com`, `dashboard.stripe.com`, `files.stripe.com`, and the Stripe-to-S3 signed redirect host (`stripe-upload-api.s3.<region>.amazonaws.com`). The allowlist is configurable at the deployment layer if additional receipt providers are needed.
- After a successful fetch, the content_type is determined by magic-byte sniff (not the server's `Content-Type` header). The file name is taken from `Content-Disposition` if present, then the URL path, then a fallback `receipt.<ext>`.
- Same one-shot + duplicate pre-check as `freeagent_create_expense` (no auto-retry on 5xx; duplicate scan runs before POST).
- Returns the same fields as `freeagent_create_expense`, plus `attachment_source_url` (the final URL after redirects).

### freeagent_create_expense_from_gmail -- inputs and write-safety (ADR-073)

For receipts that arrive as a Gmail **attachment** with no downloadable link (Cloudflare's monthly invoice is the driving case). All expense fields are identical to `freeagent_create_expense`; the attachment is replaced with:

| Field | Type | Notes |
|---|---|---|
| `gmail_message_id` | string | The per-message `id` from the Gmail `get_thread` tool. The Worker fetches that message's attachment server-side via the Gmail API. |
| `attachment_filename` | string (optional) | Exact filename to select when the message has several attachments. If omitted, the first PDF/PNG/JPEG/GIF attachment is used. Named attachments of other types are **refused** (unlike the retired bridge, which served any type on this branch). |

**Behaviour:**
- The bytes are fetched from the Gmail REST API (`worker/src/gmail/gmailApiClient.ts`, `gmail.readonly` refresh-token grant) **before** creating the expense. If the attachment can't be retrieved (auth error, message/attachment not found, message not labelled, not a PDF/image, > 5 MB), no expense is created.
- **The `Receipts` Gmail label is the authorization**, checked fail-closed on the message before any attachment is touched. A not-labelled error means: apply the label (Gmail UI, a filter, or the Gmail MCP's `label_message`) and retry. There is no sender allowlist and no per-vendor configuration.
- Google API responses are trusted transport, not attacker-supplied URLs, so no SSRF allowlist applies — but the returned bytes are magic-byte + 5 MB validated in core (`buildAttachmentFromBytes`) before attaching, exactly as the URL path is.
- The model never carries the bytes — it passes only `gmail_message_id`. Data flow: Gmail API → Worker → FreeAgent.
- Same one-shot + duplicate pre-check as `freeagent_create_expense`. Returns the same fields plus `attachment_source: "gmail"`.
- Only registered when `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` + `GOOGLE_REFRESH_TOKEN` are all set on the Worker; otherwise absent from `tools/list`. Setup: `docs/ADR-073-gmail-api-client.md` + `scripts/mint-gmail-token.sh`.

### freeagent_update_bank_transaction_explanation -- inputs and write-safety

Updates an **existing** bank transaction explanation (`PUT /v2/bank_transaction_explanations/:id`). The driving case is recoding a category — for example from category `813` Pension Creditor (`https://api.freeagent.com/v2/categories/813`) to category `350` Pension (Personal/Stakeholder) (`https://api.freeagent.com/v2/categories/350`) — and optionally clearing FreeAgent's review flag (`marked_for_review: false`). It does not create or delete explanations, and it cannot change the amount or the date.

**Inputs:**

| Field | Type | Notes |
|---|---|---|
| `explanation` | URL or numeric id string | Required. `https://api.freeagent.com/v2/bank_transaction_explanations/<id>` or a bare id such as `"4421"`. |
| `category` | Full category URL | Optional. Must be `https://api.freeagent.com/v2/categories/<id>`. A bare category id (`"350"`) is rejected so it cannot be confused with an explanation id. Look up ids with `freeagent_api_get` path `/categories`. |
| `description` | string 1–2000 chars | Optional. Replaces the explanation description. Omit to leave it unchanged. |
| `marked_for_review` | boolean | Optional. `false` marks the explanation reviewed. `true` flags it for review. A string `"false"` is rejected. |

At least one of `category`, `description`, or `marked_for_review` is required. Any other key — including `gross_value`, `dated_on`, `bank_transaction`, VAT fields, and attachments — is rejected by the schema.

**Behaviour:**

- **GET first.** The tool reads `GET /v2/bank_transaction_explanations/:id` before writing. If that read fails, or the body has no `bank_transaction_explanation`, no PUT is sent.
- **Partial PUT.** The body is `{ "bank_transaction_explanation": { ... } }` containing only the allowlisted fields you supplied. Omitted fields are left as FreeAgent stored them.
- **Before/after.** On success the result is `{ updated: true, url, id, applied, before, after }`. `before` and `after` each include `category`, `description`, `marked_for_review`, plus `dated_on`, `gross_value`, and `bank_transaction` so you can confirm the amount and date did not move. `applied` is the list of fields sent.
- **One-shot, no auto-retry.** A 5xx, 4xx (including 422), 429, or network error on the PUT is surfaced without a second attempt. The sole exception is the shared write-client rule: a single refresh-and-retry on a 401, which FreeAgent rejects before the update is applied. On any other error, verify the explanation in FreeAgent before retrying.
- **`freeagent_api_get` cannot be used as a write path.** The escape hatch accepts only a `path` and issues a GET.

Registered on both the local stdio server and the Worker whenever `canWrite` is true (it does not need the Gmail or receipt-upload sources).

## Known risks tracked

- **Mailbox-wide `gmail.readonly` credential in Worker secrets (ADR-073)** — the Gmail refresh token can read the whole mailbox, not just receipts; the `Receipts`-label check bounds what the *tool path* serves, not the credential's scope. Accepted trade for deleting the ADR-072 public `/exec` surface (spoofable allowlist, oracle, replay, unauthenticated quota-DoS). Mitigations: same trust boundary as the FreeAgent OAuth secrets; one-click revocation at myaccount.google.com/permissions; Internal-type app so the token never expires silently mid-flow. Residual: a Worker-secrets compromise reads mail — the zero-Google-credential alternative (Cloudflare Email Routing ingress) is documented in ADR-073 as the future direction if that residual ever becomes unacceptable.
- **Upstream FreeAgent refresh-token chain expiry from inactivity** — FreeAgent refresh tokens lapse if unused for a long stretch (30–90d floor). **Mitigated**: the daily cron warmth job (see "Cron token warmth" below) refreshes the token before it can lapse, keeping the chain alive indefinitely. Residual risk: the cron cannot bootstrap from an empty `FREEAGENT_KV`, and a silently-failing cron (zone suspended, Cloudflare scheduling outage) for >30d would still lose the chain — monitor the `warmth` field in `freeagent_status`.
- **Issued client refresh tokens have a 365-day TTL** (raised from 30d so client grants don't lapse from moderate disuse). They rotate on each use (two-token sliding window), and the warmth cron exercises the upstream chain every few days. Security note: a leaked-but-unused client refresh token is valid up to a year — after any suspected exposure, wipe `OAUTH_KV` (panic-button runbook above) to invalidate all issued grants.
- **KV eventual consistency on upstream refresh-token rotation** — two concurrent isolates (or the cron + a user call) can both refresh against stale upstream tokens; one wins the KV write, the other's stored refresh becomes `invalid_grant`. Mitigation: in-isolate mutex in `core/client.ts`; the cron's near-expiry-only refresh minimises overlap windows. Cross-isolate races are accepted at v0.3; promote `KVTokenStore` → Durable Object on first observed `invalid_grant` in production.
- **`admin` query param in URLs and logs** — Cloudflare access logs URLs verbatim. The worker redacts the param **case-insensitively** from its own log emissions (`oauth/adminGate.ts:redactAdminParam` — catches `?admin=`, `?ADMIN=`, `?Admin=`, etc.) but Cloudflare's edge logs still see the raw URL, and the browser keeps the post-submit URL with admin in it in its history. Mitigation: ADMIN_SECRET rotation runbook above. Long-term hardening: replace URL admin with a `POST /admin/login` session cookie.

### What breaks when X is wiped

| Wiped | Symptom | Recovery |
|---|---|---|
| `OAUTH_KV` (library state) | All issued MCP tokens 401; all registered clients gone. Cowork / Claude Code / etc. retry with auto-DCR on next call. | Operator re-approves through the admin gate the next time each client connects. Upstream FreeAgent tokens untouched. |
| `FREEAGENT_KV` (single `freeagent:tokens` key) | Worker has issued OAuth tokens but can't call FreeAgent — every tool call returns `FreeAgentNotAuthorizedError`. Issued MCP tokens themselves remain valid. | Re-run the inner FreeAgent OAuth manually (visit `/authorize?admin=...` through a real OAuth client flow) so a fresh upstream tuple lands in KV. ~5 min. **The daily warmth cron cannot recover from a wipe — it only keeps an existing token warm.** |
| Both KVs | All clients 401 + no upstream connection. | Full re-bootstrap: re-DCR per client (automatic) + re-run inner FreeAgent OAuth. ~10 min total. |
- **DCR is unauthenticated by spec (RFC 7591)** — any internet host can register a client. Mitigation: client registration does not grant access; only `/authorize` completion does, and that requires the admin secret. Risk is KV bloat. **Mitigation gap**: WAF rate-limit on `/register` is not yet configured. See TODO below.
- **`workers-oauth-provider` v0.7.0 pinned exact** — minor releases can change the library's KV key shape. Pin to exact version, read CHANGELOG before bumping.
- **Stateless POST locks out server-push** — the MCP transport is in JSON response mode (no SSE). Resource subscriptions / sampling would need an SSE retrofit.

## Edge rate-limit on /oauth/register

Two layers active:

1. **Cloudflare WAF Rate Limiting Rule** (landed 2026-05-21, ruleset and rule IDs are in the Cloudflare dashboard).
   - Expression: `(http.host eq "freeagent-mcp.example.com" and http.request.uri.path eq "/oauth/register" and http.request.method eq "POST")`
   - Rate: **2 requests per 10 seconds per IP per colo** (Free plan caps `period` and `mitigation_timeout` at 10s — see [Cloudflare docs](https://developers.cloudflare.com/waf/rate-limiting-rules/parameters/)).
   - Action: **block** for 10s, then resume counting.
   - Enforced at Cloudflare's edge **before** the request reaches the Worker — verified live with 8 rapid requests (first 2 → 201, next 6 → 429, then 201 again after the window).
   - Manage via API: `curl -H "Authorization: Bearer $CF_TOKEN" https://api.cloudflare.com/client/v4/zones/$ZONE_ID/rulesets/phases/http_ratelimit/entrypoint`.

2. **In-Worker Rate Limit binding** ([worker/src/index.ts](worker/src/index.ts) checks `env.DCR_RATELIMIT.limit({ key: ip })`). Defense-in-depth; currently inert on wrangler 3 `[[unsafe.bindings]]` syntax. Will activate when the wrangler 4 upgrade lands.

## Cron token warmth

A `scheduled()` handler ([worker/src/index.ts](worker/src/index.ts) → [worker/src/upstream/warmth.ts](worker/src/upstream/warmth.ts)) fires **daily at 04:00 UTC** (`[triggers] crons = ["0 4 * * *"]`) and keeps the upstream FreeAgent refresh-token chain alive perpetually — independent of whether you make any MCP calls.

- **What it does**: loads the upstream token from `FREEAGENT_KV`; if expiry is within **48h**, refreshes it (rotating the FreeAgent refresh token) and saves the new pair; records the outcome to a `freeagent:warmth` KV key.
- **Why daily / 48h**: FreeAgent refresh tokens lapse from inactivity (30–90d floor). A daily check with a 48h window tolerates two missed cron runs before the chain could break — a 30–90× safety margin. Refreshing only near-expiry (not every run) avoids manufacturing refresh-token rotation races (architect ADR-041).
- **How to confirm it's working**: `freeagent_status` surfaces a `warmth` field (`{ lastRunAt, lastStatus }`) — `lastStatus` is one of `refreshed` / `skipped_fresh` / `no_tokens` / `invalid_grant` / `error`. Real-time: `cd worker && npx wrangler tail --format=pretty`. **If `warmth.lastRunAt` is more than ~2 days stale, the cron has stopped — investigate.**
- **What it cannot do**: it keeps an *existing valid* token warm. It cannot bootstrap from an empty `FREEAGENT_KV` (a wipe still needs a manual re-auth — see the table above) and cannot recover from a FreeAgent-side revocation. The library's expired-data purge also runs on this same cron (reaps stale DCR client registrations).

The OAuth library's own `scheduled()` purge is delegated to from the same handler, so expired tokens/grants/clients in `OAUTH_KV` are reaped automatically.

## Testing

```bash
cd freeagent-mcp
npm test          # vitest, ~50 tests, runs in <1s
```

Plain vitest (Node env) — everything under test is pure TS or uses Web-standard globals (`URL`, `fetch`, `crypto`); `KVNamespace` is faked in-memory and `fetch` is stubbed for the warmth tests. Coverage:
- `test/urlResolution.test.ts` — pins the S4 traversal guard (`resolveFreeAgentUrl`). This is the closed-loop test for the regression that took the worker down (`new URL(path, base)` discarding `/v2`).
- `test/warmth.test.ts` — all cron paths (no_tokens / skipped_fresh / refreshed-with-rotation / invalid_grant-doesn't-clear / never-throws / 48h boundary).
- `test/schemas.test.ts`, `test/dates.test.ts`, `test/adminGate.test.ts`, `test/escape.test.ts` — pure-function coverage.

## TODO

- [ ] **DCR `client_name` hint validation** — currently any client name string is accepted on `/register`. Consider rejecting names that look like impersonation attempts.
- [ ] **Token revocation endpoint exercise** — library advertises `revocation_endpoint = /oauth/token` (same URL, RFC 7009). Smoke test before relying on it.
- [ ] **Observability dashboard** — Workers logs are tailed manually. Wire a Logpush job to send `/authorize`, `/oauth/token`, and `scheduled` warmth events to durable storage for audit.
- [ ] **Bump wrangler to v4** — current pinned `^3.78.0` works but Rate Limiting bindings are first-class in v4 (no `[[unsafe.bindings]]`), which would activate the in-Worker DCR rate-limit as a second layer behind the edge WAF rule.
- [ ] **Enable Cloudflare account 2FA** — Dashboard → My Profile → Authentication. Account-level vulnerability; without 2FA, compromise of the Cloudflare login = compromise of the worker.

## Source files referenced

- [`FreeAgentService.swift`](../finance-copilot/FinanceCopilot/FinanceCopilot/FinanceCopilot/Services/FreeAgentService.swift) — Swift reference (pagination, refresh, 401 retry contract).
- [`actual-bridge/src/index.js`](../finance-copilot/actual-bridge/src/index.js) — sibling Node service. Unused by this MCP.
- [`@cloudflare/workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider) — OAuth 2.1 provider library.
- [MCP authorization spec](https://modelcontextprotocol.io/specification/draft/basic/authorization) — protocol surface.
