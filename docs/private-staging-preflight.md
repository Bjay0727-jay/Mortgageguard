# Private staging preflight

Mortgage Guard's existing live deployment is not staging. Keep the staging stack
on its own ref; do not merge it to the live branch to make deployment available.

GitHub only exposes a manual workflow when the workflow file is present on the
[default branch](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow#configuring-a-workflow-to-run-manually).
This repository's staging workflow is currently only in the staging stack.
If a future decision is made to add a default-branch workflow entry, make that a
separate change after the legacy production-on-main risk is addressed. That is not
required for the following read-only check and does not unblock private ingress.

## Verify a candidate without writes

From an exact, tested staging checkout, run:

```sh
pnpm --filter @mortgageguard/api exec tsx scripts/staging-deploy.ts --check-only
```

Use the dedicated Workers Free account only. Supply the independent account,
direct Neon host, storage origin, Access domain, and Hyperdrive ID verification
values used in the staging workflow. Set `STAGING_PREFLIGHT_DATABASE_ORIGIN` to
`postgres://<verified-direct-branch-host>/neondb` without a username or password.
Supply `STAGING_STORAGE_ENDPOINT` without credentials. Use a scoped
`STAGING_CLOUDFLARE_API_TOKEN` with only the reads needed for the Workers subdomain,
Access organization, and Hyperdrive inventory. Do not paste it in a conversation.
No Postgres, storage, or test-user credentials are needed. Keep
`STAGING_NO_CARD_ACCESS_VERIFIED` unset until the actual account is independently
verified to have both Workers Free and no-billing private ingress.

Check-only can read the approved origins and confirm that Access and
cache-disabled Hyperdrive are present. It cannot create or update anything, does
not connect to Postgres or the object store, and does not confirm billing terms.
A missing Access organization is a **stop**, not permission to enable a public
Worker address. Running the deploy command itself outside a GitHub manual
dispatch fails closed.

## Hosted acceptance still required

A no-billing sign-in alternative would require a separate design and explicit
proof for named users, signed-out denial on page/API/asset routes, a non-public
backend, no alternate preview URLs, and fail-closed recovery. It must not bypass
the current staging workflow's Access requirement. Even after access is solved,
exercise the real cold and warm web/API paths on the
[Workers Free CPU limit](https://developers.cloudflare.com/workers/platform/limits/)
before declaring the plan suitable. Local browser tests do not prove that limit,
the real queue transport, hosted storage, or any cross-brokerage provider controls.
