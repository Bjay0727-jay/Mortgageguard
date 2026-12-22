# Private synthetic staging

This is not the legacy deployment. Do not deploy with the default Web config
or use the production API, storage, secrets, or data. There is no public route
in either staging configuration. Branch Previews are not staging queue consumers.

From this directory, build and inspect the dedicated Worker without deploying:

```sh
NEXT_PUBLIC_MG_SAME_ORIGIN=1 NEXT_PUBLIC_API_URL= pnpm exec opennextjs-cloudflare build --config wrangler.staging.toml
pnpm exec wrangler deploy --dry-run --config wrangler.staging.toml
```

Staging runs in the existing paid Cloudflare account; usage above the plan's
included amounts is billed.
Provision staging-only Neon, Hyperdrive, KV, queues and DLQs; use no metered
R2. Bind the private API only to the staging Web Worker. Create the Access
allowlist before attaching the intended Web hostname, and set
`MG_STAGING_ORIGIN` to that exact HTTPS origin (no trailing slash). Confirm
signed-out denial for both the Web app and its API paths and no workers.dev,
Version URL, or branch Preview exposing the API. Verify the exact deployed
commit, the bound staging database, and two synthetic brokerage accounts.

Storage adapter, application/database setup, and hosted acceptance are
separate steps. Build and dry run do not prove access or isolation.

## Automated deploy

`.github/workflows/staging.yml` runs `apps/api/scripts/staging-deploy.ts`. It provisions and deploys staging, adds two fictional brokerages, and checks that signed-out visitors are sent to sign-in. It does nothing until every secret below is saved in the `mortgageguard-staging` GitHub environment.

Staging shares the existing paid Cloudflare account with live apps. The deploy only creates or changes resources with staging names. It stops if another app uses the same database, or if another Access application covers the staging address.

One-time setup:

1. In Cloudflare, create two placeholder Workers named exactly `mortgageguard-api-staging` and `mortgageguard-web-staging`. A token can only be limited to Workers that already exist.
2. Open **Zero Trust**. If it isn't set up, choose the Free plan.
3. In **Manage Account > Account API Tokens**, create a token with an expiry date and only these permissions:
   - Workers **Editor**, scope **Specified Workers**: the two placeholders
   - Workers **Metadata Read-Only** for all Workers
   - Workers KV Storage, Queues and Hyperdrive: Edit
   - Access: Apps and Policies: Edit
   - Access: Organizations, Identity Providers, and Groups: Edit
4. In GitHub, open **Settings > Environments > mortgageguard-staging**, limit deployment branches to `claude/hopeful-pascal-cl7arq`, and add the secrets below.

The token can't change live Workers. Its other permissions cover the whole account, including live key-value stores, queues, database connections and sign-in rules, so keep it only in this GitHub environment and delete it when the pilot ends.

| Secret | Value |
| --- | --- |
| `STAGING_CLOUDFLARE_ACCOUNT_ID` | The Cloudflare account ID |
| `STAGING_CLOUDFLARE_API_TOKEN` | The token from step 3 |
| `STAGING_DATABASE_URL` | Neon's direct connection string, without `-pooler` |
| `STAGING_STORAGE_ENDPOINT` | Neon's `AWS_ENDPOINT_URL_S3` |
| `STAGING_STORAGE_REGION` | Neon's `AWS_REGION` |
| `STAGING_STORAGE_ACCESS_KEY_ID` | Neon's `AWS_ACCESS_KEY_ID` (storage read and write) |
| `STAGING_STORAGE_SECRET_ACCESS_KEY` | Neon's `AWS_SECRET_ACCESS_KEY` |
| `STAGING_ACCESS_EMAILS` | Testers' email addresses, separated by commas |
| `STAGING_CEDAR_PASSWORD` | Password for `cedar-owner@example.invalid`, at least 16 characters |
| `STAGING_ELM_PASSWORD` | A different password for `elm-owner@example.invalid` |

Files go to the private Neon buckets `mortgageguard-staging-documents` and `mortgageguard-staging-audit`; staging has no R2 bindings. The site address is masked in the public workflow log. Find it in the Cloudflare dashboard under the web Worker's `workers.dev` address.
