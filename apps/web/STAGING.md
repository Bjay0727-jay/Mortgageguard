# Private synthetic staging

This is not the legacy deployment. Do not deploy with the default Web config
or use the production API, storage, secrets, or data. There is no public route
in either staging configuration. Branch Previews are not staging queue consumers.

From this directory, build and inspect the dedicated Worker without deploying:

```sh
NEXT_PUBLIC_MG_SAME_ORIGIN=1 NEXT_PUBLIC_API_URL= pnpm exec opennextjs-cloudflare build --config wrangler.staging.toml
pnpm exec wrangler deploy --dry-run --config wrangler.staging.toml
```

The only intended hosted target is a dedicated Workers Free account with no
billing or overage authorization. Do not use the paid account or deploy to the
legacy site. If private Access needs a card or overage authorization, stop before
enabling a route or supplying the workflow credentials. Use the disposable
PostgreSQL acceptance run instead; it does not prove hosted behavior.

Provision staging-only Neon, Hyperdrive, KV, queues and DLQs; use no metered
R2. Bind the private API only to the staging Web Worker. Create the Access
allowlist before attaching the intended Web hostname, and set
`MG_STAGING_ORIGIN` to that exact HTTPS origin (no trailing slash). Confirm
signed-out denial for both the Web app and its API paths and no workers.dev,
Version URL, or branch Preview exposing the API. Verify the exact deployed
commit, the bound staging database, and two synthetic brokerage accounts.

Storage adapter, application/database setup, and hosted acceptance are
separate steps. Build and dry run do not prove access or isolation.

## Manual deployment gate

`.github/workflows/staging.yml` has no push trigger. Keep it unarmed until a
supported no-card private Access path is verified. A successful GitHub build or
manual checkbox is not proof that the account is Free.

Before enabling a deploy:

1. Verify the dedicated Cloudflare account shows **Workers Free** and verify the
   intended Zero Trust organization permits private Access without a card or
   overage authorization. If not, do not run the deploy.
2. In Neon, independently match the exact Free project, branch, direct database
   host and branch storage origin. Confirm the dedicated staging Hyperdrive
   configuration points at that database and has query caching disabled.
3. In GitHub, use the restricted `mortgageguard-staging` environment and set
   `STAGING_VERIFIED_FREE_ACCOUNT_ID`, `STAGING_VERIFIED_NEON_HOST`,
   `STAGING_VERIFIED_STORAGE_ORIGIN`, `STAGING_VERIFIED_HYPERDRIVE_ID`, and
   `STAGING_VERIFIED_ACCESS_DOMAIN` from that independent review. Set
   `STAGING_NO_CARD_ACCESS_VERIFIED=yes` only after both Free and Access checks
   pass. Do not commit credentials or destination identifiers to the repo.
4. Supply only staging-scoped secrets using the environment. Restrict the
   deployment token to the dedicated staging account and the exact Workers,
   and grant the minimum needed permissions. Do not reuse the legacy token.

The script rejects account, database, branch storage, Access, or Hyperdrive
mismatches before writes. It reuses the existing cache-off connection rather
than creating or overwriting one. Keep the API private and prove signed-out
denial on the web hostname before calling staging available. Do not add
public or preview ingress just to make a probe work.

Credential names are defined in the manual workflow. File uploads and
audit exports use the two dedicated private Neon buckets, never R2.
