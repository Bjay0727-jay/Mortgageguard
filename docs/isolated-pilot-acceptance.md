# Isolated broker pilot acceptance

This is an engineering release gate, not a claim that staging exists or that the product meets any particular legal requirement.

## Environment gate

- **No-cost-only staging:** use a dedicated hard-limited free project, not a shared metered plan or a paid plan’s included allowance. The separate Neon Free project is verified blank. Do not enable billable storage, paid features, or overage-capable subscriptions to complete the pilot. If a hosted component cannot meet this constraint, prove the workflow locally and mark that hosted component NOT RUN. **Exception, approved 2026-12-22:** the staging Workers, queues, key-value stores and database connection may run in the existing paid Cloudflare account, using staging-only names. Neon stays on its Free plan and staging uses no R2.

- Cana Ridge Technologies operates the service; use dedicated Mortgage Guard resources and fresh test accounts, not any Assure, CRM, or legacy Mortgage Guard resources.
- Use a private web Worker and a separate API Worker. Record the web and API revisions, actual service targets, and exact allowed web origin. No fallback to the production API.
- Use an empty, dedicated Postgres database with staging-only credentials through its own Hyperdrive configuration. Apply repository schema with stop-on-error and verify it before inserting fictional data. Use the direct, unpooled Neon endpoint for this binding and disable Hyperdrive query caching for read-after-write acceptance. Do not copy or branch from production data.
- Use dedicated document and export buckets, both KV namespaces, and both queues with their dead-letter queues. Confirm the API actually consumes messages from the staging queue names. Compare exact identities with production before enabling migrations or writes. Stop on any collision, placeholder or unknown binding. Do not use the production deployment workflow to provision or deploy staging.
- Restrict ingress to authorized testers and block outbound email and live loan-system calls. Use synthetic sign-in accounts with distinct roles under two fictional brokerages. Never reuse or change live accounts.

## Prepare the synthetic pilot

1. After blank-schema install, verify no companies or users exist. The normal invite flow needs an existing administrator. Use an operator-approved bootstrap on the exact isolated database to provision a named synthetic owner and company for each fictional brokerage. Use unique credentials and the application’s established password handling. Never use shared defaults, copy a live account, or put credentials in test artifacts.
2. Set the staging API’s `APP_BASE_URL` to the private staging **web** origin. From the owning test brokerage, create and accept a normal staff invite through the copied link, with email disabled. Verify the invitation points to the staging web origin and works only for the expected brokerage. Keep the token out of logs and screenshots.
3. Use the normal Setup → Load Texas Rules action in staging for the **fictional** Texas loan. Confirm the rule-status response and that the checklist event was actually processed before interpreting any empty checklist. This is an engineering fixture, not a choice about the real broker’s pilot state or a proof of regulatory coverage.

## First hosted browser run

1. Sign in as Brokerage A staff and create a fictional loan; capture its internal identifier. Reopen it from the pipeline and confirm it is the same record.
2. Open the loan review with a missing required document. Upload a valid fictional PDF, reopen the exact loan and confirm the new document, then download and compare bytes. Verify any existing transition gate blocks an ineligible move and a permitted move is recorded in history once. For the expired-document packet regression, use a separately prepared expired-status metadata fixture in staging; the normal upload form creates an uploaded document, not an expired one.
3. Generate fresh JSON/HTML evidence packets for the same loan with inventory on and off. Confirm the selected loan and readiness findings match; only the inventory changes. Confirm regulatory source inclusion follows the separate control. No packet is an eligibility determination.
4. Reopen an older loan not in the default picker list from its direct link and verify the displayed selection, the requested loan, and the packet identifier agree. A failed lookup must not enable generation.
5. Sign in as Brokerage B; confirm its pipeline and exports exclude Brokerage A. Verify ordinary application authorization also refuses opening or downloading those known A records under the B identity. Do not use any real records.
6. Record served revisions, fixture identifiers, and separate PASS, FAIL, BLOCKED, or NOT RUN results. Remove test uploads/exports under the staging retention policy. Do not invite a real broker until authorized sign-in and tenant separation pass in the hosted environment.

## Routing and export proof

- Decide the browser API route at build time. A blank API base is not a same-origin mode: the shared API client and the original-document download currently fall back to localhost. If using same-origin routing, explicitly support it in both callers and prove the web Worker forwards API paths to the dedicated deployed staging API. If using separate origins, verify authenticated requests, preflight, and downloads through the actual private access policy.
- Upload one fictional PDF, download the original under the authorized test identity and compare bytes with the uploaded fixture. Then use **Loan → Audit Review → Evidence Packets** to generate and download fresh JSON and HTML for the same loan. Verify file types, the loan identifier, authorization, and the inventory/citation controls in the two artifacts. Confirm browser requests use the intended staging origin, not localhost or the old API, and there is no unintended reuse of cached private binaries.
- **Reports → Evidence Packet** is a separate JSON reporting workflow with its own permission and date-range scope. It is not evidence that the Audit Review path or its output controls work. Do not remove date-range reporting or broaden roles to make the walkthrough pass. Use working-summary wording, not a claim of examination readiness.

## What this pilot does not accept

- Loading Texas rules establishes a synthetic checklist fixture, not a complete reporting calendar. [PR #78](https://github.com/Bjay0727-jay/Mortgageguard/pull/78) repairs the period column width; it does not establish calendar coverage. Mark reporting periods **NOT RUN** unless separately tested on the disposable database: load rules, generate 2026 and 2027 explicitly around a fixed January UTC clock, and rerun. Verify one Q1 2026 entry per obligation despite legacy setup rows, the still-upcoming prior-year Q4 entry, and preservation of any synthetic filing status and evidence. Do not delete filing records to get a pass.
- Treat the transaction-log CSV as Excel-compatible, not a verified examiner workbook. Keep the JSON/HTML working summary separate. A separate third-party processing/underwriting log and any specific examination request are out of scope until applicability and output requirements are confirmed.
- [PR #78](https://github.com/Bjay0727-jay/Mortgageguard/pull/78) proves both staging queue handlers against local Postgres, not hosted queue transport. In hosted staging, confirm the exact fictional loan has its rule-derived checks, one synchronous creation entry and its distinct async audit entry. Track interrupted save and duplicate delivery separately; the happy path is not proof of either.

## Next product slice

Make the existing pipeline and loan file a daily broker workspace: show assigned owner, current stage, next action, and missing documents without adding a second loan store. Follow with real document-request and assignment workflows using tenant-scoped authorization and an audit trail. Keep live LOS integration out of this slice until the broker's vendor and sandbox path are known.
