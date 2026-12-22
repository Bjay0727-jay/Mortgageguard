# Private synthetic staging

This is not the legacy deployment. Do not deploy with the default Web config
or use the production API, storage, secrets, or data. There is no public route
in either staging configuration. Branch Previews are not staging queue consumers.

From this directory, build and inspect the dedicated Worker without deploying:

```sh
NEXT_PUBLIC_MG_SAME_ORIGIN=1 NEXT_PUBLIC_API_URL= pnpm exec opennextjs-cloudflare build --config wrangler.staging.toml
pnpm exec wrangler deploy --dry-run --config wrangler.staging.toml
```

Before adding an ingress, verify the account can host staging at no cost.
Provision staging-only Neon, Hyperdrive, KV, queues and DLQs; use no metered
R2. Bind the private API only to the staging Web Worker. Create the Access
allowlist before attaching the intended Web hostname, and set
`MG_STAGING_ORIGIN` to that exact HTTPS origin (no trailing slash). Confirm
signed-out denial for both the Web app and its API paths and no workers.dev,
Version URL, or branch Preview exposing the API. Verify the exact deployed
commit, the bound staging database, and two synthetic brokerage accounts.

Storage adapter, application/database setup, and hosted acceptance are
separate steps. Build and dry run do not prove access or isolation.
