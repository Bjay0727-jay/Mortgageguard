# Isolated broker pilot acceptance

This is an engineering release gate, not a claim that staging exists or that the product meets any particular legal requirement.

## Environment gate

- Use a private web Worker and a separate API Worker. Record the web and API revisions, actual service targets, and exact allowed web origin. No fallback to the production API.
- Use an empty, dedicated Postgres database with staging-only credentials through its own Hyperdrive configuration. Apply repository schema with stop-on-error and verify it before inserting fictional data. Do not copy or branch from production data.
- Use dedicated document and export buckets, both KV namespaces, and both queues. Confirm the API actually consumes messages from the staging queue names. Compare exact identities with production before enabling migrations or writes. Stop on any collision, placeholder or unknown binding. Do not use the production deployment workflow to provision or deploy staging.
- Restrict ingress to authorized testers and block outbound email and live loan-system calls. Use synthetic sign-in accounts with distinct roles under two fictional brokerages. Never reuse or change live accounts.

## First hosted browser run

1. Sign in as Brokerage A staff and create a fictional loan; capture its internal identifier. Reopen it from the pipeline and confirm it is the same record.
2. Open the loan review. Use an expired required document and confirm the loan-specific checklist flags it. Verify that any existing transition gate blocks an ineligible move and that a permitted move is recorded in history once.
3. Generate fresh JSON/HTML evidence packets for the same loan with inventory on and off. Confirm the selected loan and readiness findings match; only the inventory changes. Confirm regulatory source inclusion follows the separate control. No packet is an eligibility determination.
4. Reopen an older loan not in the default picker list from its direct link and verify the displayed selection, the requested loan, and the packet identifier agree. A failed lookup must not enable generation.
5. Sign in as Brokerage B; confirm its pipeline and exports exclude Brokerage A. Verify ordinary application authorization also refuses opening or downloading those known A records under the B identity. Do not use any real records.
6. Record served revisions, fixture identifiers, and separate PASS, FAIL, BLOCKED, or NOT RUN results. Remove test uploads/exports under the staging retention policy. Do not invite a real broker until authorized sign-in and tenant separation pass in the hosted environment.

## Next product slice

Make the existing pipeline and loan file a daily broker workspace: show assigned owner, current stage, next action, and missing documents without adding a second loan store. Follow with real document-request and assignment workflows using tenant-scoped authorization and an audit trail. Keep live LOS integration out of this slice until the broker's vendor and sandbox path are known.
