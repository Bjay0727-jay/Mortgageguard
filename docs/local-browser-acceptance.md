# Private browser walkthrough (synthetic only)

This optional check runs the existing intake-to-export acceptance fixture, then opens
the real Mortgage Guard web app in Chromium. It uses disposable PostgreSQL and
test-only, in-memory storage, queues and KV. It does not use Cloudflare, Neon,
provider credentials, hosted test accounts, a tunnel, or actual borrower data.

## Run on a development machine

1. Use a clean checkout with Node 22 and the repository's pnpm version. From the
   repository root run `pnpm install --frozen-lockfile` and
   `pnpm --filter @mortgageguard/api exec playwright install chromium`.
   Use Playwright's OS setup instructions if Chromium needs system libraries.
2. Start a disposable PostgreSQL instance on IPv4 loopback with a new, empty
   database named `mortgageguard_synthetic`. This test creates tables and fixtures;
   it refuses a non-loopback URL or an existing application schema. Do not use a
   provider database or forward a port to one. Use a fresh disposable database for
   every run and discard it after testing.
3. Leave TCP ports 3000 and 8787 free. Run (Bash, with your disposable database URL):
   ```sh
   export MG_SYNTHETIC_DATABASE_URL='postgres://postgres@127.0.0.1:5432/mortgageguard_synthetic'
   MG_SYNTHETIC_BROWSER=1 pnpm --filter @mortgageguard/api exec tsx scripts/synthetic-bootstrap-smoke.ts
   ```
   The example uses a local test instance configured without a password. Adjust
   your local port and authentication as needed; do not commit credentials.

The browser must sign in as a fictional owner, follow the exact loan from the
broker queue, show its required and optional transaction-log gaps, generate its
working evidence packet, download its exact JSON and HTML with the inventory off,
verify the original PDF bytes from the loan file, and confirm that a second
brokerage cannot open the loan.
The accompanying API fixture covers document bytes, stage rules, queue delivery
handlers and JSON/HTML packet export against the same disposable database. The
normal API-only command is unchanged when `MG_SYNTHETIC_BROWSER` is unset.

**Not hosted acceptance:** This does not prove public ingress protection,
Cloudflare queue transport, Neon object storage, or deployed build identity.
Those checks remain in [the isolated pilot checklist](isolated-pilot-acceptance.md).
