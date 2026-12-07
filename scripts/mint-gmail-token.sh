#!/usr/bin/env bash
# mint-gmail-token.sh — one-time mint of the gmail.readonly refresh token (ADR-073).
#
# RUN THIS YOURSELF in an interactive terminal (it opens a browser and uses your
# 1Password CLI session). It never prints a secret value, and no secret value
# ever appears in process argv (ps-visible) — credentials travel via env,
# stdin pipes, or a 0600 temp file only.
#
# Prerequisites (one-time, Google Cloud console):
#   1. A GCP project with the Gmail API enabled.
#   2. OAuth consent screen: type INTERNAL (Workspace-only — no verification,
#      no 7-day testing-mode expiry; Google may revoke after ~6 months of
#      inactivity — regular use keeps the token alive).
#   3. An OAuth client of type "Desktop app".
#   4. A 1Password item "freeagent-mcp Gmail API" in the Dev vault with fields:
#        client_id      (text)      — from the OAuth client
#        client_secret  (password)  — from the OAuth client
#      (Paste them in the 1Password UI so they never touch shell history.)
#
# What it does:
#   - Runs the loopback OAuth flow for scope gmail.readonly (offline access,
#     PKCE S256).
#   - Stores the refresh token in 1Password as a Dev-vault DOCUMENT
#     "freeagent-mcp Gmail refresh token" (op item edit would put the value in
#     argv; op document create takes a file path, so only the temp path is
#     argv-visible).
#   - Injects all three values into the Worker via `wrangler secret put` (stdin).
set -euo pipefail

OP_ITEM="op://<vault>/freeagent-mcp Gmail API"
OP_DOC_TITLE="freeagent-mcp Gmail refresh token"
SCOPE="https://www.googleapis.com/auth/gmail.readonly"
PORT=8765
REDIRECT="http://127.0.0.1:${PORT}"
WORKER_DIR="$(cd "$(dirname "$0")/../worker" && pwd)"

command -v op >/dev/null || { echo "1Password CLI (op) is required." >&2; exit 1; }

CLIENT_ID="$(op read "${OP_ITEM}/client_id")"
CLIENT_SECRET="$(op read "${OP_ITEM}/client_secret")"

# PKCE (S256) — recommended even for Desktop-app clients.
VERIFIER="$(openssl rand -hex 48)"
CHALLENGE="$(printf '%s' "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')"
STATE="$(openssl rand -hex 16)"

# client_id is a public identifier (not a secret) — safe in the URL.
AUTH_URL="https://accounts.google.com/o/oauth2/v2/auth?client_id=${CLIENT_ID}&redirect_uri=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "$REDIRECT")&response_type=code&scope=$(python3 -c 'import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=""))' "$SCOPE")&access_type=offline&prompt=consent&state=${STATE}&code_challenge=${CHALLENGE}&code_challenge_method=S256"

echo "Opening the consent screen in your browser (approve as you@example.com)..."
open "$AUTH_URL"

# Catch the loopback redirect, then exchange the code — all inside python3 so
# the client secret / auth code / verifier are passed via ENV, never argv.
# The refresh token is written to a 0600 temp file (never printed).
TOKEN_FILE="$(mktemp)"
chmod 600 "$TOKEN_FILE"
trap 'rm -P "$TOKEN_FILE" 2>/dev/null || rm -f "$TOKEN_FILE"' EXIT

MINT_PORT="$PORT" MINT_STATE="$STATE" MINT_CLIENT_ID="$CLIENT_ID" \
MINT_CLIENT_SECRET="$CLIENT_SECRET" MINT_VERIFIER="$VERIFIER" \
MINT_REDIRECT="$REDIRECT" MINT_OUT="$TOKEN_FILE" python3 - <<'PY'
import json, os, sys, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

port = int(os.environ["MINT_PORT"])
want_state = os.environ["MINT_STATE"]
result = {}

class H(BaseHTTPRequestHandler):
    def do_GET(self):
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        state_ok = q.get("state", [""])[0] == want_state
        if state_ok and "code" in q:
            result["code"] = q["code"][0]
            msg = b"<h3>Done - return to the terminal.</h3>"
        elif state_ok and "error" in q:
            result["error"] = q["error"][0]
            msg = b"<h3>Authorization error - return to the terminal.</h3>"
        else:
            msg = b"<h3>Ignored (no code / state mismatch).</h3>"
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write(msg)
    def log_message(self, *a):  # never log request lines (they carry the code)
        pass

srv = HTTPServer(("127.0.0.1", port), H)
while "code" not in result and "error" not in result:
    srv.handle_request()
if "error" in result:
    sys.exit(f"OAuth error: {result['error']} — consent denied or Google rejected the request.")

body = urllib.parse.urlencode({
    "client_id": os.environ["MINT_CLIENT_ID"],
    "client_secret": os.environ["MINT_CLIENT_SECRET"],
    "code": result["code"],
    "code_verifier": os.environ["MINT_VERIFIER"],
    "grant_type": "authorization_code",
    "redirect_uri": os.environ["MINT_REDIRECT"],
}).encode()
req = urllib.request.Request("https://oauth2.googleapis.com/token", data=body,
                             headers={"content-type": "application/x-www-form-urlencoded"})
try:
    with urllib.request.urlopen(req) as res:
        payload = json.load(res)
except urllib.error.HTTPError as e:
    # Surface only the status — the error body can echo request parameters.
    sys.exit(f"Token exchange failed: HTTP {e.code}")
rt = payload.get("refresh_token")
if not rt:
    sys.exit("Token exchange returned no refresh_token (was consent granted with prompt=consent?)")
with open(os.environ["MINT_OUT"], "w") as f:
    f.write(rt)
PY

# Canonical home first (1Password) — document create takes the FILE PATH in
# argv, never the value. Then the Worker secrets, all via stdin.
op document create "$TOKEN_FILE" --title "$OP_DOC_TITLE" --vault Dev \
  --file-name refresh_token.txt >/dev/null

cd "$WORKER_DIR"
printf '%s' "$CLIENT_ID"     | npx wrangler secret put GOOGLE_CLIENT_ID
printf '%s' "$CLIENT_SECRET" | npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN < "$TOKEN_FILE"

echo "Done. Refresh token stored as 1Password document '${OP_DOC_TITLE}' (Dev) and all three GOOGLE_* Worker secrets set."
echo "Verify with: npx wrangler secret list"
echo "Re-provision later with: op document get \"${OP_DOC_TITLE}\" --vault Dev | npx wrangler secret put GOOGLE_REFRESH_TOKEN"
