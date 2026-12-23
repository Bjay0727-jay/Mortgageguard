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

// Small valid one-page PDF. All offsets are bytes because content is ASCII.
function syntheticPdf(): string {
  const stream = "0.5 w 20 20 160 80 re S\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] /Resources << >> /Contents 4 0 R >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [i, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
  }
  return pdf + `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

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
        delete: async (key: string) => { entries.delete(key); },
      };
    };
    const bucket = () => {
      const objects = new Map<string, BodyInit>();
      return {
        get: async (key: string) => objects.has(key) ? { body: objects.get(key) } : null,
        put: async (key: string, value: BodyInit) => { objects.set(key, value); },
        delete: async (key: string) => { objects.delete(key); },
      };
    };
    // The loopback harness runs every request and queue delivery in one Node
    // process, so idle request-local clients keep their sockets until expiry.
    // Tag only harness connections and pace sequential invocations on observed
    // capacity; never increase the DB limit or serialize the explicit replay race.
    const appUrl = `${url.href}?idle_timeout=1&application_name=mortgageguard-smoke-app`;
    let peakObservedSessions = 0;
    let throttleCount = 0;
    async function awaitAppSessionsAtMost(limit: number) {
      const deadline = Date.now() + 4_000;
      for (;;) {
        const [row] = await sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = 'mortgageguard-smoke-app'`;
        const active = Number(row.n);
        peakObservedSessions = Math.max(peakObservedSessions, active);
        if (active <= limit) return;
        if (Date.now() >= deadline) throw new Error(`Loopback smoke connections did not drain below ${limit}`);
        throttleCount++;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
    }
    const invoke = async <T>(run: () => Promise<T>): Promise<T> => {
      await awaitAppSessionsAtMost(8);
      return run();
    };
    const complianceQueue = "mortgageguard-staging-compliance";
    const auditQueue = "mortgageguard-staging-audit";
    const complianceMessages: ComplianceEvent[] = [];
    const auditMessages: AuditEvent[] = [];
    const env = {
      HYPERDRIVE: { connectionString: appUrl },
      JWT_SECRET: randomBytes(32).toString("base64url"),
      ENVIRONMENT: "staging",
      COMPLIANCE_QUEUE_NAME: complianceQueue,
      AUDIT_QUEUE_NAME: auditQueue,
      SESSIONS: kv(), RULE_CACHE: kv(), DOCUMENTS: bucket(), EXPORTS: bucket(),
      COMPLIANCE_QUEUE: { send: async (event: ComplianceEvent) => { complianceMessages.push(event); } },
      AUDIT_QUEUE: { send: async (event: AuditEvent) => { auditMessages.push(event); } },
    } as unknown as Env;
    const request = (path: string, body?: object, token?: string, method = body ? "POST" : "GET") =>
      invoke(() => worker.fetch(new Request("http://localhost/api/v1" + path, {
        method,
        headers: { ...(body && !(body instanceof FormData) && { "content-type": "application/json" }), ...(token && { authorization: `Bearer ${token}` }) },
        ...(body && { body: body instanceof FormData ? body : JSON.stringify(body) }),
      }), env));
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

    // Rules exist but no checklist delivery has happened. A packet is a working
    // summary, never evidence that an empty checklist means the loan can advance.
    const early = await request(`/evidence-packets/loan/${loan.id}`, { includeDocuments: false }, tokens[0]);
    assert.equal(early.status, 201, "Working summary remains available during initialization");
    const { packet: earlyPacket, record: earlyRecord } = await early.json() as any;
    assert.ok(earlyPacket.blockers.some((b: { code: string }) => b.code === "loan_checklist_unconfirmed"));
    assert.equal(earlyPacket.sections.find((s: { key: string }) => s.key === "stage_gate").items[0].canAdvance, false);
    for (const format of ["json", "html"]) {
      const response = await request(`/evidence-packets/${earlyRecord.id}/download?format=${format}`, undefined, tokens[0]);
      assert.equal(response.status, 200);
      assert.ok((await response.text()).includes("Compliance checklist is not yet confirmed"));
    }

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
    await invoke(() => worker.queue(batch(complianceQueue, compliance[0]), env));
    const [interrupted] = await sql`SELECT count(*)::int AS total FROM compliance_checks WHERE loan_id = ${loan.id}`;
    assert.equal(interrupted.total, 0, "An interrupted initialization must roll back all its rows");
    assert.equal(acknowledged, 0);
    assert.equal(retried, 1);
    await sql.unsafe("DROP TRIGGER synthetic_stop_checklist ON compliance_checks; DROP FUNCTION synthetic_stop_checklist();");

    await invoke(() => worker.queue(batch(complianceQueue, compliance[0]), env));
    await invoke(() => worker.queue(batch(auditQueue, audit[0]), env));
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
    await awaitAppSessionsAtMost(8);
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

    await intakeToExport();
    console.log(`PASS: two synthetic owners; interrupted checklist rolled back; concurrent replays preserved ${checks.total} unique checks, recorded progress, and one async audit row.`);
    await awaitAppSessionsAtMost(0);
    console.log(`PASS: loopback application sessions drained (peak observed ${peakObservedSessions}, wait polls ${throttleCount}).`);
    console.log("PASS: intake to audit export, stage gate, corrected-loan replay, outbox delivery, and brokerage isolation.");

    // One fictional loan from guided intake through JSON/HTML audit packets.
    async function intakeToExport() {
      const [cedar, elm] = tokens;
      const read = async <T = any>(response: Response, status: number, label: string): Promise<T> => {
        const payload = await response.json() as any;
        assert.equal(response.status, status, `${label}: ${payload.error ?? "unexpected status"}`);
        return payload;
      };
      const deliver = async (queue: string, messages: (ComplianceEvent | AuditEvent)[]) => {
        const before = retried;
        for (const body of messages.splice(0)) await invoke(() => worker.queue(batch(queue, body), env));
        assert.equal(retried, before, `Every ${queue} message must be handled`);
      };
      complianceMessages.length = 0;
      auditMessages.length = 0;

      // Postgres arrays round-trip as arrays, not "{TX,FL}".
      const saved = await read(await request("/company/settings", { licenseStates: ["TX", "FL"] }, cedar, "PATCH"), 200, "Save licensed states");
      assert.deepEqual(saved.company.licenseStates, ["TX", "FL"]);
      const context = await read(await request("/loans/new/context", undefined, cedar), 200, "Intake settings");
      assert.deepEqual(context.licensedStates, ["TX", "FL"]);
      assert.deepEqual(context.ruleLoadStatus, { TX: true, FL: false });

      const staff = await sql`SELECT id, company_id FROM users`;
      const staffOf = (companyId: string) => staff.find((row) => row.company_id === companyId)!.id as string;
      const intake = {
        borrowerFirstName: "Example", borrowerLastName: "Borrower", propertyAddress: "2 Fictional Lane",
        propertyCity: "Example City", propertyState: "TX", propertyZip: "00000", loanPurpose: "purchase",
        loanProduct: "conventional", loanType: "fixed", lienPosition: "first", occupancyType: "primary",
      };
      await read(await request("/loans", { ...intake, loanNumber: "SYNTHETIC-X", processorUserId: staffOf(companyIds[1]) }, cedar), 400, "Other brokerage's staff");
      const { loan: assigned } = await read(await request("/loans", { ...intake, loanNumber: "SYNTHETIC-002", processorUserId: staffOf(companyIds[0]) }, cedar), 201, "Assigned intake");
      assert.equal(assigned.processor_user_id, staffOf(companyIds[0]));

      // A repeated or simultaneous save returns one loan; another loan can't reuse its number.
      const repeat = { ...intake, loanNumber: "SYNTHETIC-004", requestId: crypto.randomUUID() };
      const saves = await Promise.all([1, 2, 3].map(() => request("/loans", repeat, cedar)));
      assert.deepEqual(saves.map((save) => save.status).sort(), [200, 200, 201]);
      assert.equal(new Set(await Promise.all(saves.map(async (save) => (await save.json() as any).loan.id))).size, 1);
      await read(await request("/loans", { ...repeat, requestId: crypto.randomUUID() }, cedar), 409, "Reused loan number");
      const race = await Promise.all([1, 2].map(() => request("/loans", { ...intake, loanNumber: "SYNTHETIC-005" }, cedar)));
      assert.deepEqual(race.map((save) => save.status).sort(), [201, 409]);
      await read(await request(`/loans/${repeat.requestId}`, { loanNumber: "SYNTHETIC-005" }, cedar, "PATCH"), 409, "Rename to a used number");
      await read(await request("/loans", { ...repeat, loanNumber: "SYNTHETIC-006" }, elm), 409, "Other brokerage's request id");
      await read(await request("/loans", { ...repeat, requestId: crypto.randomUUID() }, elm), 201, "Same number, other brokerage");
      await deliver(complianceQueue, complianceMessages);
      await deliver(auditQueue, auditMessages);
      const [history4] = await sql`SELECT count(*) FILTER (WHERE event_type = 'loan_created')::int AS saved,
        count(*) FILTER (WHERE event_type = 'loan.created')::int AS audited FROM loan_timeline WHERE loan_id = ${repeat.requestId}`;
      assert.deepEqual(history4, { saved: 1, audited: 1 });

      // Deleting a document reopens its requirement and lowers the score, even
      // when its upload job runs late; deleting a replacement keeps the credit.
      const scoreOf = async () => (await read(await request(`/loans/${repeat.requestId}/score`, undefined, cedar), 200, "Score")).score as number;
      const attach = async () => {
        const form = new FormData();
        form.set("file", new File(["%PDF-1.4 fictional"], "fictional.pdf", { type: "application/pdf" }));
        form.set("documentType", "initial_loan_estimate");
        const response = await request(`/documents/upload/${repeat.requestId}`, form, cedar);
        assert.ok(response.ok, "Upload");
        return (await response.json() as any).document.id as string;
      };
      const remove = async (id: string) => read(await request(`/documents/${repeat.requestId}/${id}`, undefined, cedar, "DELETE"), 200, "Delete");
      assert.equal(await scoreOf(), 0);
      const original = await attach();
      const replacement = await attach();
      await deliver(complianceQueue, complianceMessages);
      const credited = await scoreOf();
      assert.ok(credited > 0);
      await remove(replacement);
      assert.equal(await scoreOf(), credited);
      await remove(original);
      assert.equal(await scoreOf(), 0);
      await remove(await attach());
      await deliver(complianceQueue, complianceMessages);
      assert.equal(await scoreOf(), 0);
      const [cleared] = await sql`SELECT compliance_score, docs_complete FROM loans WHERE id = ${repeat.requestId}`;
      assert.deepEqual(cleared, { compliance_score: 0, docs_complete: 0 });

      // The queue job has not run: the gate must still see the requirements.
      const gate = await read(await request(`/loans/${assigned.id}/gate/processing`, undefined, cedar), 200, "Gate preview");
      assert.equal(gate.canAdvance, false);
      assert.ok(gate.unsatisfied.length > 1);
      await read(await request(`/loans/${assigned.id}/advance`, { targetStage: "processing" }, cedar), 400, "Advance without documents");
      await deliver(complianceQueue, complianceMessages);
      const [unique] = await sql`SELECT count(*)::int AS total, count(DISTINCT required_document_id)::int AS distinct FROM compliance_checks WHERE loan_id = ${assigned.id}`;
      assert.equal(unique.total, checks.total);
      assert.equal(unique.distinct, checks.total);

      // Upload what the gate asks for, then the permitted move succeeds.
      const pdf = syntheticPdf();
      let documentId = "";
      for (const { documentType } of gate.unsatisfied) {
        const form = new FormData();
        form.set("file", new File([pdf], "fictional.pdf", { type: "application/pdf" }));
        form.set("documentType", documentType);
        documentId = (await read(await request(`/documents/upload/${assigned.id}`, form, cedar), 201, "Upload")).document.id;
      }
      const download = await request(`/documents/${assigned.id}/${documentId}/download`, undefined, cedar);
      assert.equal(download.status, 200);
      assert.equal(await download.text(), pdf);
      await read(await request(`/loans/${assigned.id}/advance`, { targetStage: "processing" }, cedar), 200, "Permitted advance");
      await deliver(complianceQueue, complianceMessages);
      await deliver(auditQueue, auditMessages);

      const history = await read(await request(`/loans/${assigned.id}/timeline?type=documents`, undefined, cedar), 200, "Filtered history");
      assert.ok(history.events.length >= gate.unsatisfied.length);
      assert.ok(history.events.every((event: { event_type: string }) => event.event_type.includes("document")));

      // Audit packets, with the document inventory shown and hidden.
      const packetIds: string[] = [];
      for (const includeDocuments of [true, false]) {
        const { packet, record } = await read(await request(`/evidence-packets/loan/${assigned.id}`, { includeDocuments }, cedar), 201, "Loan packet");
        assert.equal(packet.scope.loanId, assigned.id);
        assert.ok(!packet.blockers.some((b: { code: string }) => b.code === "loan_checklist_unconfirmed"));
        const inventory = packet.sections.find((section: { key: string }) => section.key === "documents");
        assert.equal(inventory.items.length, includeDocuments ? gate.unsatisfied.length : 0);
        packetIds.push(record.id);
      }
      for (const format of ["json", "html"]) {
        const file = await request(`/evidence-packets/${packetIds[0]}/download?format=${format}`, undefined, cedar);
        assert.equal(file.status, 200);
        assert.ok((await file.text()).includes("SYNTHETIC-002"));
      }
      // Creates the program catalog so the packet covers real program rows.
      await read(await request("/programs/bootstrap", {}, cedar), 200, "Program catalog");
      const { packet: programs } = await read(await request("/evidence-packets/programs", {}, cedar), 201, "Program packet");
      assert.ok(programs.sections.length > 0);
      const { packet: exam } = await read(await request("/evidence-packets/examination", { loanIds: [assigned.id] }, cedar), 201, "Examination packet");
      assert.deepEqual(exam.company.licensedStates, ["TX", "FL"]);

      // The other brokerage gets nothing for the same identifiers.
      for (const path of [`/loans/${assigned.id}`, `/loans/${assigned.id}/score`, `/loans/${assigned.id}/timeline`,
        `/documents/${assigned.id}/${documentId}/download`, `/evidence-packets/${packetIds[0]}/download`]) {
        assert.equal((await request(path, undefined, elm)).status, 404, `Brokerage isolation: ${path}`);
      }
      assert.equal((await request(`/evidence-packets/loan/${assigned.id}`, {}, elm)).status, 404);

      // Correct a loan before its creation job runs: old requirements stay gone.
      const { loan: corrected } = await read(await request("/loans", { ...intake, loanNumber: "SYNTHETIC-003", loanPurpose: "home_equity_50a6" }, cedar), 201, "Loan to correct");
      await read(await request(`/loans/${corrected.id}`, { loanPurpose: "purchase" }, cedar, "PATCH"), 200, "Correction");
      await deliver(complianceQueue, complianceMessages);
      const [afterCorrection] = await sql`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE rd.document_type = 'tx_home_equity_disclosure')::int AS stale
        FROM compliance_checks cc JOIN required_documents rd ON rd.id = cc.required_document_id WHERE cc.loan_id = ${corrected.id}`;
      assert.deepEqual(afterCorrection, { total: checks.total, stale: 0 });

      // Outbox events are recorded, delivered once, and attributed to a person.
      await deliver(auditQueue, auditMessages);
      const { summary } = await read(await request("/outbox/process", {}, cedar), 200, "Outbox");
      assert.ok(summary.processed > 0);
      assert.equal(summary.processed, summary.claimed);
      const redelivered = [...auditMessages];
      await deliver(auditQueue, auditMessages);
      await deliver(auditQueue, redelivered);
      const moves = await sql`SELECT performed_by FROM loan_timeline WHERE loan_id = ${assigned.id} AND event_type = 'loan.stage_advanced'`;
      assert.equal(moves.length, 1);
      assert.equal(moves[0].performed_by, staffOf(companyIds[0]));

      if (process.env.MG_SYNTHETIC_BROWSER === "1") {
        // Metadata-only expiry on this fictional loan proves hiding inventory cannot hide blockers.
        const [expired] = await sql`UPDATE loan_documents SET status='expired' WHERE id=${documentId}
          AND loan_id=${assigned.id} RETURNING id`;
        assert.equal(expired?.id, documentId);
        const { runSyntheticBrowser } = await import("./synthetic-browser");
        await runSyntheticBrowser({
          accounts,
          loanId: assigned.id,
          document: { id: documentId, filename: "fictional.pdf", bytes: Buffer.from(pdf) },
          fetch: (request) => invoke(() => worker.fetch(request, env)),
        });
      }
    }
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
