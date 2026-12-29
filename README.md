# give yourself a raise

Explore spending and recurring charges in a private web app or ChatGPT, with read-only bank access through Enable Banking.

## Run locally with sample data

Start in a fresh checkout with Node.js 22 and OpenSSL installed.

```sh
npm ci
export PRIVATE_PLUGIN_SUBJECT=local
export APP_LOGIN_PASSWORD="$(openssl rand -hex 12)"
export APP_LOGIN_SECRET="$(openssl rand -hex 32)"
echo "$APP_LOGIN_PASSWORD"
npm run dev -- --hostname localhost
```

Keep `localhost`: with `127.0.0.1`, Next.js forwards requests to `localhost` and every page fails with "socket hang up". Open the local URL printed by Next.js and sign in with the printed password. Look for **Sample analysis**. The missing Enable Banking warning is expected.

### Local bank captures

Leave `ENABLE_BANKING_CAPTURE_LOCAL` unset for normal development. Setting it to `1` outside production and Vercel can write raw bank responses, including session identifiers and transaction data, to `.local/enable-banking-captures/`. Use synthetic data for debugging. Keep this directory private, exclude it from shared archives, and delete captures when finished. Disconnecting the bank does not remove local files.

## Connect a bank or ChatGPT

Follow the [setup guide](docs/chatgpt-app.md) for Neon, Clerk, Enable Banking and ChatGPT. Use the owner's Clerk user ID for `PRIVATE_PLUGIN_SUBJECT` and generate `BANK_CONNECTION_ENCRYPTION_KEY` once with `openssl rand -base64 32`. See the [MCP contract](docs/mcp-financial-contract.md) for permissions and classification tools.

## Test

Install dependencies with `npm ci` if needed.

```sh
npm test
npm run typecheck
npm run lint
npm run smoke:mcp
```

To test storage against a temporary PostgreSQL database, put `initdb`, `pg_ctl` and `psql` on your `PATH` and run `npm run verify:storage`.

## license

MIT, see [LICENSE](LICENSE).
