#!/usr/bin/env bash
# Self-running deployment for the First LifeSavers portal.
#
# Run by GitHub Actions (.github/workflows/deploy.yml) on every push.
# It creates the Cloudflare database if it does not exist,
# applies the schema (idempotent), sets the setup-code secret, deploys the
# Worker, and writes the deployed API address into docs/config.js.
#
# Required environment:
#   CLOUDFLARE_API_TOKEN   Cloudflare API token (Workers + D1 edit)
#   CLOUDFLARE_ACCOUNT_ID  Cloudflare account ID
#   SETUP_CODE             one-time code for creating the first admin
# Optional environment (Gmail email sender, see google-apps-script/):
#   GMAIL_SCRIPT_URL       Apps Script web app URL
#   GMAIL_SCRIPT_SECRET    shared secret matching the script property
#
# Everything here runs on free tiers: GitHub Actions + GitHub Pages,
# Cloudflare Workers free plan and D1 free tier. No R2, no paid plan:
# proof uploads are stored chunked in the D1 database itself.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT/worker"

: "${CLOUDFLARE_API_TOKEN:?CLOUDFLARE_API_TOKEN is not set}"
: "${CLOUDFLARE_ACCOUNT_ID:?CLOUDFLARE_ACCOUNT_ID is not set}"
: "${SETUP_CODE:?SETUP_CODE is not set}"

DB_NAME="firstlifesavers-portal"

echo "==> Installing wrangler"
npm install --global wrangler@4 >/dev/null
wrangler --version

echo "==> Ensuring D1 database '$DB_NAME' exists"
DB_ID="$(wrangler d1 list --json 2>/dev/null | node -e '
  let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
    try { const rows=JSON.parse(s); const hit=rows.find(r=>r.name===process.argv[1]);
      if (hit) process.stdout.write(hit.uuid||hit.id||""); } catch(e) {}
  });' "$DB_NAME" || true)"
if [ -z "$DB_ID" ]; then
  wrangler d1 create "$DB_NAME"
  DB_ID="$(wrangler d1 list --json | node -e '
    let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>{
      const rows=JSON.parse(s); const hit=rows.find(r=>r.name===process.argv[1]);
      if (hit) process.stdout.write(hit.uuid||hit.id||"");
    });' "$DB_NAME")"
fi
if [ -z "$DB_ID" ]; then
  echo "ERROR: could not find or create D1 database '$DB_NAME'" >&2
  exit 1
fi
echo "    database_id: $DB_ID"

echo "==> Writing wrangler.toml"
sed "s/REPLACE_WITH_D1_DATABASE_ID/$DB_ID/" wrangler.toml.example > wrangler.toml

echo "==> Applying database schema (safe to re-run)"
wrangler d1 execute "$DB_NAME" --remote --file=schema.sql --yes

echo "==> Setting SETUP_CODE secret"
printf '%s' "$SETUP_CODE" | wrangler secret put SETUP_CODE

# Gmail email sender (Google Sheet Apps Script). Optional: when the
# GMAIL_SCRIPT_URL / GMAIL_SCRIPT_SECRET repository secrets are not set
# yet, emails simply stay queued in the outbox and nothing breaks.
if [ -n "${GMAIL_SCRIPT_URL:-}" ] && [ -n "${GMAIL_SCRIPT_SECRET:-}" ]; then
  echo "==> Setting Gmail Apps Script secrets"
  printf '%s' "$GMAIL_SCRIPT_URL" | wrangler secret put GMAIL_SCRIPT_URL
  printf '%s' "$GMAIL_SCRIPT_SECRET" | wrangler secret put GMAIL_SCRIPT_SECRET
else
  echo "==> Gmail not connected yet (no GMAIL_SCRIPT_URL/SECRET); emails will queue"
fi

echo "==> Deploying Worker"
DEPLOY_OUT="$(wrangler deploy 2>&1 | tee /dev/stderr)"
API_URL="$(printf '%s\n' "$DEPLOY_OUT" | grep -Eo 'https://[A-Za-z0-9.-]+\.workers\.dev' | head -1 || true)"
if [ -z "$API_URL" ]; then
  echo "ERROR: deploy finished but no workers.dev URL found in output" >&2
  exit 1
fi
echo "    API URL: $API_URL"

echo "==> Checking API health"
for i in 1 2 3 4 5; do
  if curl -fsS "$API_URL/api/health" | grep -q '"ok":true'; then
    echo "    health OK"
    break
  fi
  echo "    waiting for Worker to come up ($i/5)..."
  sleep 5
  if [ "$i" = "5" ]; then
    echo "ERROR: $API_URL/api/health did not return ok" >&2
    exit 1
  fi
done

echo "==> Writing API address into docs/config.js"
node -e '
  const fs = require("fs");
  const path = process.argv[1], url = process.argv[2];
  let text = fs.readFileSync(path, "utf8");
  text = text.replace(/API_BASE:\s*"[^"]*"/, `API_BASE: "${url}"`);
  fs.writeFileSync(path, text);
' "$ROOT/docs/config.js" "$API_URL"

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "api_url=$API_URL" >> "$GITHUB_OUTPUT"
fi
echo "==> Done. Portal API: $API_URL"
