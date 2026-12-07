# ADR-073 — Replace the Apps Script Gmail bridge with a direct Gmail API client

Date: 2026-08-02 · Status: accepted · Supersedes: ADR-072

## Context

ADR-072's bridge served Gmail attachment bytes to the Worker from a Google Apps
Script web app deployed **"Execute as: Me" / "Who has access: Anyone"** — a
public, unauthenticated URL running with full Gmail read authority,
gated by a static bearer in the POST body plus a sender allowlist in Script
Properties. A security review (2026-08-02, three-agent: code audit + Google-side
research + alternatives research) found:

- **Public surface**: the `/exec` URL was open to unauthenticated quota-DoS
  (every request executes as the owner to check the token; Apps Script has no
  WAF/rate-limit story), and its capability-URL secrecy was the real perimeter.
- **Allowlist spoofable**: substring match against the whole `From` header
  (display name included) — `"Cloudflare.com Billing" <attacker@evil.tld>`
  passed a `cloudflare.com` fragment.
- **`filename_hint` bypassed the MIME filter**: any attachment type was served
  when named exactly.
- **Error oracle**: distinct error strings allowed message-id/filename probing.
- **No replay protection, no rate limit, non-timing-safe compare.**
- **Operational friction**: Script Properties are not API-editable, so every
  new receipt vendor required a manual Google-UI allowlist edit (the failure
  that triggered the review: AWS + Hetzner receipts were unfilable).
- **No middle path**: restricting the deployment below "Anyone" requires the
  caller to present a Google credential — the exact thing ADR-072 existed to
  avoid — so hardening-in-place converges on this ADR's design anyway.

## Decision

1. **Delete the Apps Script bridge** (`apps-script/`, `appsScriptClient.ts`,
   `APPS_SCRIPT_URL`/`APPS_SCRIPT_SECRET`). The Apps Script deployment itself
   must be **archived** in the Apps Script editor — an abandoned deployment's
   `/exec` URL stays live.
2. **The Worker calls the Gmail REST API directly**
   (`worker/src/gmail/gmailApiClient.ts`): refresh-token grant → `labels` →
   `messages.get` → `attachments.get`. Credentials are an **Internal-type**
   OAuth client on the example.com Workspace (no Google verification; refresh
   tokens do not expire) with scope **`gmail.readonly`**, stored as Worker
   secrets (`GOOGLE_CLIENT_ID/SECRET/REFRESH_TOKEN`; canonical copies in
   1Password `op://<vault>/freeagent-mcp Gmail API`; minted via
   `scripts/mint-gmail-token.sh`). Revocation = one click at
   myaccount.google.com/permissions.
3. **Authorization is a Gmail label, not a sender allowlist.** The client
   serves a message's attachment only if the message carries the label named by
   `GMAIL_RECEIPTS_LABEL` (default `Receipts`), checked fail-closed before any
   attachment is touched. The label is granted per-message — by the owner in Gmail,
   by a Gmail filter, or by the agent via the Gmail MCP's label tools during
   the normal filing flow — so a **new vendor requires zero configuration**.
4. The allowed-type filter applies on **both** attachment-selection branches
   (fixing the hint bypass), the ≤5 MB cap is pre-checked from the declared
   part size, and `buildAttachmentFromBytes` (magic-byte + 5 MB) remains the
   final content floor. Google error bodies are not surfaced (status only).

## Security trade accepted

A mailbox-wide `gmail.readonly` credential now lives in Worker secrets — the
same trust boundary as the FreeAgent OAuth tokens. In exchange: no public
inbound endpoint exists at all, the spoofing/oracle/replay/DoS findings are
structurally eliminated, and revocation is instant and observable. The label
check bounds what the *tool path* will serve; it is defense-in-depth, not the
credential's scope. The zero-Google-credential alternative (Cloudflare Email
Routing ingress to a staging Worker) was evaluated and documented as a possible
future direction; it was not chosen now because it replaces the prompt-driven
ask-and-book flow with a push/staging model and a larger build, and Worker-routed
email currently lacks populated SPF/DKIM/DMARC verdicts (open Cloudflare issue).

## Migration checklist

- [ ] GCP project + Gmail API + Internal consent screen + Desktop OAuth client
- [ ] `scripts/mint-gmail-token.sh` (stores 1Password fields + Worker secrets)
- [ ] Create the `Receipts` label in Gmail
- [ ] Deploy the Worker; `/mcp` re-auth so the client refreshes its tool cache
- [ ] Verify end-to-end (first candidates: AWS `EUINGB26-3270628`, Hetzner
      `080001074555` — parked unbooked for exactly this)
- [ ] **Archive** the Apps Script deployment (Deploy → Manage deployments)
- [ ] `wrangler secret delete APPS_SCRIPT_URL` + `APPS_SCRIPT_SECRET`
- [ ] Delete the `RECEIPT_BEARER`/`SENDER_ALLOWLIST` Script Properties and the
      1Password item `freeagent-mcp Gmail bridge`
