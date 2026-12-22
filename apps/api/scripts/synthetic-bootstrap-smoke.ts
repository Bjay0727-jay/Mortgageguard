/**
 * Local acceptance fixture only. Never use a database that has application
 * tables. The loopback listener must be a disposable Postgres instance, not a
 * tunnel. The script intentionally does not provision hosted users.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import postgres from "postgres";
import worker from "../src/index";
import type { Env, ComplianceEvent, AuditEvent } from "../src/env";
import { hashPassword } from "../src/lib/passwords";

async function main() {
  const input = process.env.MG_SYNTHETIC_DATABASE_URL;
  if (!input) throw new Error("Set MG_SYNTHETIC_DATABASE_URL for a disposable loopback database");
  const url = new URL(input);
  if (!["postgres:", "postgresql:"].includes(url.protocol) ||
      url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/mortgageguard_synthetic" ||
      url.search || url.hash) throw new Error("Expected a direct connection to loopback mortgageguard_synthetic");

  const sql = postgres(url.href, { max: 1, fetch_types: false });
  try {
    const schema = await readFile(new URL("../../../scripts/db-setup.sql", import.meta.url), "utf8");
    const accounts = [
      { company: "Fictional Cedar Brokerage", name: "Cedar Test Owner", email: "cedar-owner@example.invalid", password: randomBytes(30).toString("base64url") },
      { company: "Fictional Elm Brokerage", name: "Elm Test Owner", email: "elm-owner@example.invalid", password: randomBytes(30).toString("base64url") },
    ];
    const companyIds = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(83277411)`;
      const [target] = await tx`SELECT current_database() AS db,
        (SELECT count(*)::int FROM pg_tables WHERE schemaname NOT IN ('information_schema', 'pg_catalog') AND schemaname NOT LIKE 'pg_%') AS tables`;
      assert.equal(target.db, "mortgageguard_synthetic");
      assert.equal(target.tables, 0, "Refusing to initialize a database with existing tables");
      await tx.unsafe(schema);
      const [blank] = await tx`SELECT (SELECT count(*)::int FROM users) AS users,
        (SELECT count(*)::int FROM companies) AS companies`;
      assert.equal(blank.users, 0);
      assert.equal(blank.companies, 0);

      const ids: string[] = [];
      for (const a of accounts) {
        const [company] = await tx`INSERT INTO companies (name) VALUES (${a.company}) RETURNING id`;
        const hash = await hashPassword(a.password);
        await tx`INSERT INTO users (company_id, name, email, role, password_hash)
          VALUES (${company.id}, ${a.name}, ${a.email}, 'company_admin', ${hash})`;
        ids.push(company.id);
      }
      return ids;
    });

    const kv = () => {
      const entries = new Map<string, string>();
      return {
        get: async (key: string, type?: string) => {
          const value = entries.get(key);
          return value == null ? null : type === "json" ? JSON.parse(value) : value;
        },
        put: async (key: string, value: string) => { entries.set(key, value); },
      };
    };
    const complianceQueue = "mortgageguard-staging-compliance";
    const auditQueue = "mortgageguard-staging-audit";
    const complianceMessages: ComplianceEvent[] = [];
    const auditMessages: AuditEvent[] = [];
    const env = {
      HYPERDRIVE: { connectionString: url.href },
      JWT_SECRET: randomBytes(32).toString("base64url"),
      ENVIRONMENT: "staging",
      COMPLIANCE_QUEUE_NAME: complianceQueue,
      AUDIT_QUEUE_NAME: auditQueue,
      SESSIONS: kv(), RULE_CACHE: kv(),
      COMPLIANCE_QUEUE: { send: async (event: ComplianceEvent) => { complianceMessages.push(event); } },
      AUDIT_QUEUE: { send: async (event: AuditEvent) => { auditMessages.push(event); } },
    } as unknown as Env;
    const request = (path: string, body?: object, token?: string) =>
      worker.fetch(new Request("http://localhost/api/v1" + path, {
        method: body ? "POST" : "GET",
        headers: { ...(body && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) },
        ...(body && { body: JSON.stringify(body) }),
      }), env);
    const tokens: string[] = [];
    for (const [i, a] of accounts.entries()) {
      const response = await request("/auth/login", { email: a.email, password: a.password });
      assert.equal(response.status, 200, "Named test owner must sign in");
      const payload = await response.json() as { token: string; user: { companyId: string; role: string; name: string } };
      assert.equal(payload.user.companyId, companyIds[i]);
      assert.equal(payload.user.role, "company_admin");
      assert.equal(payload.user.name, a.name);
      tokens.push(payload.token);
    }

    const rules = await request("/setup/load-rules", { state: "TX" }, tokens[0]);
    assert.equal(rules.status, 200);
    const created = await request("/loans", {
      loanNumber: "SYNTHETIC-001", borrowerFirstName: "Example", borrowerLastName: "Borrower",
      propertyAddress: "1 Fictional Lane", propertyCity: "Example City", propertyState: "TX", propertyZip: "00000",
      loanPurpose: "purchase", loanProduct: "conventional", loanType: "fixed", lienPosition: "first", occupancyType: "primary",
    }, tokens[0]);
    assert.equal(created.status, 201);
    const { loan } = await created.json() as { loan: { id: string; company_id: string } };
    assert.equal(loan.company_id, companyIds[0]);
    assert.equal((await request(`/loans/${loan.id}`, undefined, tokens[0])).status, 200);
    assert.equal((await request(`/loans/${loan.id}`, undefined, tokens[1])).status, 404);
    const otherList = await request("/loans", undefined, tokens[1]);
    assert.equal(otherList.status, 200);
    const list = await otherList.json() as { loans: unknown[] };
    assert.deepEqual(list.loans, []);
    assert.equal((await request("/auth/register", {})).status, 403);
    const compliance = complianceMessages.filter((message) => message.loanId === loan.id);
    const audit = auditMessages.filter((message) => message.entityType === "loan" && message.entityId === loan.id);
    assert.equal(compliance.length, 1);
    assert.equal(audit.length, 1);

    let acknowledged = 0;
    let retried = 0;
    const batch = (queue: string, body: ComplianceEvent | AuditEvent) => ({
      queue, messages: [{ body, ack: () => { acknowledged++; }, retry: () => { retried++; } }],
    }) as unknown as MessageBatch<ComplianceEvent | AuditEvent>;
    await assert.rejects(worker.queue(batch("compliance-events", compliance[0]), env), /No valid consumer mapping/);
    await assert.rejects(worker.queue(batch(complianceQueue, compliance[0]), { ...env, AUDIT_QUEUE_NAME: complianceQueue }), /No valid consumer mapping/);
    await assert.rejects(worker.queue(batch(auditQueue, audit[0]), { ...env, AUDIT_QUEUE_NAME: undefined }), /No valid consumer mapping/);
    assert.equal(acknowledged, 0);

    // Fail after a checklist write in the same transaction, then retry.
    await sql.unsafe(`CREATE FUNCTION synthetic_stop_checklist() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT count(*) FROM compliance_checks WHERE loan_id = NEW.loan_id) >= 1 THEN
          RAISE EXCEPTION 'synthetic checklist interruption';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER synthetic_stop_checklist BEFORE INSERT ON compliance_checks
        FOR EACH ROW EXECUTE FUNCTION synthetic_stop_checklist();`);
    await worker.queue(batch(complianceQueue, compliance[0]), env);
    const [interrupted] = await sql`SELECT count(*)::int AS total FROM compliance_checks WHERE loan_id = ${loan.id}`;
    assert.equal(interrupted.total, 0, "An interrupted initialization must roll back all its rows");
    assert.equal(acknowledged, 0);
    assert.equal(retried, 1);
    await sql.unsafe("DROP TRIGGER synthetic_stop_checklist ON compliance_checks; DROP FUNCTION synthetic_stop_checklist();");

    await worker.queue(batch(complianceQueue, compliance[0]), env);
    await worker.queue(batch(auditQueue, audit[0]), env);
    assert.equal(acknowledged, 2);
    assert.equal(retried, 1);
    const [checks] = await sql`SELECT count(*)::int AS total FROM compliance_checks WHERE loan_id = ${loan.id}`;
    const [loanCount] = await sql`SELECT docs_required FROM loans WHERE id = ${loan.id}`;
    assert.ok(checks.total > 0, "Rule-derived checks must exist on the saved loan");
    assert.equal(loanCount.docs_required, checks.total);
    const [timeline] = await sql`SELECT
      count(*) FILTER (WHERE event_type = 'loan_created')::int AS creation,
      count(*) FILTER (WHERE event_type = 'loan.created')::int AS audit
      FROM loan_timeline WHERE loan_id = ${loan.id}`;
    assert.equal(timeline.creation, 1);
    assert.equal(timeline.audit, 1);
    const [first] = await sql`SELECT id FROM compliance_checks WHERE loan_id = ${loan.id} ORDER BY id LIMIT 1`;
    await sql`UPDATE compliance_checks SET result = 'pass', checked_at = NOW() WHERE id = ${first.id}`;
    await Promise.all([
      worker.queue(batch(complianceQueue, compliance[0]), env),
      worker.queue(batch(complianceQueue, compliance[0]), env),
      worker.queue(batch(auditQueue, audit[0]), env),
      worker.queue(batch(auditQueue, audit[0]), env),
    ]);
    assert.equal(acknowledged, 6);
    assert.equal(retried, 1);
    const [replay] = await sql`SELECT
      (SELECT count(*)::int FROM compliance_checks WHERE loan_id = ${loan.id}) AS total,
      (SELECT count(DISTINCT required_document_id)::int FROM compliance_checks WHERE loan_id = ${loan.id}) AS distinct,
      (SELECT result FROM compliance_checks WHERE id = ${first.id}) AS result,
      (SELECT count(*)::int FROM loan_timeline WHERE loan_id = ${loan.id} AND event_type = 'loan.created') AS audit`;
    assert.deepEqual(replay, { total: checks.total, distinct: checks.total, result: "pass", audit: 1 });
    console.log(`PASS: two synthetic owners; interrupted checklist rolled back; concurrent replays preserved ${checks.total} unique checks, recorded progress, and one async audit row.`);
  } finally {
    await sql.end();
  }
}

main().then(() => process.exit(0), (error: unknown) => {
  // Do not print a connection URL, SQL statement, or auth response.
  console.error("Synthetic bootstrap smoke failed:", error instanceof assert.AssertionError ? error.message :
    error instanceof Error && !process.env.MG_SYNTHETIC_DATABASE_URL ? error.message : "check the disposable database and test configuration");
  process.exit(1);
});
