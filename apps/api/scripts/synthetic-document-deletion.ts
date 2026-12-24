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
    let failStorageDelete = false;
    const bucket = (kind: string) => {
      const objects = new Map<string, BodyInit>();
      return {
        objects,
        get: async (key: string) => objects.has(key) ? { body: objects.get(key) } : null,
        put: async (key: string, value: BodyInit) => { objects.set(key, value); },
        delete: async (key: string) => { if (kind === "documents" && failStorageDelete) throw new Error("synthetic storage outage"); objects.delete(key); },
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
    const docs = bucket("documents");
    const exports = bucket("exports");
    const env = {
      HYPERDRIVE: { connectionString: appUrl },
      JWT_SECRET: randomBytes(32).toString("base64url"),
      ENVIRONMENT: "staging",
      COMPLIANCE_QUEUE_NAME: complianceQueue,
      AUDIT_QUEUE_NAME: auditQueue,
      SESSIONS: kv(), RULE_CACHE: kv(), DOCUMENTS: docs, EXPORTS: exports,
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


    const [cedar, elm] = tokens;
    const batch = (queue: string, body: ComplianceEvent | AuditEvent) => ({
      queue, messages: [{ body, ack: () => {}, retry: () => { throw Error("unexpected retry"); } }],
    }) as unknown as MessageBatch<ComplianceEvent | AuditEvent>;
    await invoke(() => worker.queue(batch(complianceQueue, compliance[0]), env));
    const [required] = await sql`SELECT rd.document_type, cc.id AS check_id FROM compliance_checks cc JOIN required_documents rd ON rd.id=cc.required_document_id WHERE cc.loan_id=${loan.id} AND rd.is_mandatory=true ORDER BY rd.weight DESC LIMIT 1`;
    assert.ok(required);
    const rows = async () => await sql`SELECT id, file_name, file_path, status, document_type FROM loan_documents WHERE loan_id = ${loan.id}`;
    const upload = (name: string, type: string) => {
      const fd = new FormData();
      fd.append("file", new File([syntheticPdf()], name, { type: "application/pdf" }));
      fd.append("documentType", type);
      return request("/documents/upload/" + loan.id, fd, cedar);
    };
    const download = (id: string, token = cedar) => request("/documents/" + loan.id + "/" + id + "/download", undefined, token);
    const original = await upload("fictional-original.pdf", required.document_type);
    assert.equal(original.status, 201);
    const originalRow = (await original.json() as any).document;
    assert.equal((await download(originalRow.id)).status, 200);
    assert.equal((await download(originalRow.id, elm)).status, 404);
    // Deliver the original upload so its requirement is counted before deletion.
    const message = complianceMessages.find(m => m.type === "document.uploaded" && (m.payload as any)?.documentId === originalRow.id)!;
    assert.ok(message); await invoke(() => worker.queue(batch(complianceQueue, message), env));
    const [checkBefore] = await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`;
    assert.equal(checkBefore.result, "pass");
    const scoreBefore = (await sql`SELECT compliance_score FROM loans WHERE id=${loan.id}`)[0].compliance_score;
    await sql.unsafe(`CREATE FUNCTION synthetic_fail_doc_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic delete rollback'; END $$;
      CREATE TRIGGER synthetic_fail_doc_delete BEFORE DELETE ON loan_documents FOR EACH ROW EXECUTE FUNCTION synthetic_fail_doc_delete();`);
    const failedDelete = await request("/documents/" + loan.id + "/" + originalRow.id, undefined, cedar, "DELETE");
    const remaining = (await rows()).find(r=>r.id===originalRow.id);
    const originalAfter = await download(originalRow.id);
    const [scoreAfter] = await sql`SELECT compliance_score FROM loans WHERE id=${loan.id}`;
    const [checkAfter] = await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`;
    console.log(JSON.stringify({case:"delete-db-rollback",checkBefore:checkBefore.result,checkAfter:checkAfter.result,http:failedDelete.status,metadataRetained:!!remaining,status:remaining?.status,bytesPresent:docs.objects.has(originalRow.file_path),downloadHttp:originalAfter.status,scoreBefore,scoreAfter:scoreAfter.compliance_score}));
    assert.equal(failedDelete.status, 500);
    assert.ok(remaining);
    assert.equal(originalAfter.status, 200);
    assert.equal(await originalAfter.text(), syntheticPdf());
    assert.equal(checkAfter.result, "pass");
    assert.equal(scoreAfter.compliance_score, scoreBefore);
    assert.ok(Number(scoreBefore) > 0);
    await sql.unsafe("DROP TRIGGER synthetic_fail_doc_delete ON loan_documents; DROP FUNCTION synthetic_fail_doc_delete();");

    const remove = (id: string, token = cedar) => request("/documents/" + loan.id + "/" + id, undefined, token, "DELETE");
    assert.equal((await remove(originalRow.id, elm)).status, 404);
    assert.ok(docs.objects.has(originalRow.file_path));

    // Fail after the metadata delete, while the score is being stored.
    await sql.unsafe(`CREATE FUNCTION synthetic_fail_score_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic score rollback'; END $$;
      CREATE TRIGGER synthetic_fail_score_update BEFORE UPDATE OF compliance_score ON loans FOR EACH ROW EXECUTE FUNCTION synthetic_fail_score_update();`);
    assert.equal((await remove(originalRow.id)).status, 500);
    assert.ok((await rows()).some(r => r.id === originalRow.id));
    assert.equal(await (await download(originalRow.id)).text(), syntheticPdf());
    assert.equal((await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`)[0].result, "pass");
    assert.equal((await sql`SELECT compliance_score FROM loans WHERE id=${loan.id}`)[0].compliance_score, scoreBefore);
    const [noReceipt] = await sql`SELECT count(*)::int n FROM loan_timeline WHERE loan_id=${loan.id} AND event_type='document.deleted'`;
    assert.equal(noReceipt.n, 0);
    await sql.unsafe("DROP TRIGGER synthetic_fail_score_update ON loans; DROP FUNCTION synthetic_fail_score_update();");
    console.log(JSON.stringify({case:"delete-score-rollback",http:500,originalPdfIntact:true,check:"pass",scoreRetained:true}));

    const completed = await remove(originalRow.id);
    assert.equal(completed.status, 200);
    assert.equal((await completed.json() as any).storageCleanup, "completed");
    assert.equal((await download(originalRow.id)).status, 404);
    assert.equal(docs.objects.has(originalRow.file_path), false);
    const [afterSuccess] = await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`;
    assert.equal(afterSuccess.result, "pending");
    assert.ok(Number((await sql`SELECT compliance_score FROM loans WHERE id=${loan.id}`)[0].compliance_score) < Number(scoreBefore));
    const [receipt] = await sql`SELECT metadata FROM loan_timeline WHERE loan_id=${loan.id} AND event_type='document.deleted' AND metadata->>'documentId'=${originalRow.id}`;
    assert.equal(receipt.metadata.storageKey, originalRow.file_path);
    const [finished] = await sql`SELECT count(*)::int n FROM loan_timeline WHERE loan_id=${loan.id} AND event_type='document.storage_cleanup_completed' AND metadata->>'documentId'=${originalRow.id}`;
    assert.equal(finished.n, 1);
    await invoke(() => worker.queue(batch(complianceQueue, message), env));
    assert.equal((await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`)[0].result, "pending");
    console.log(JSON.stringify({case:"delete-success-and-late-replay",http:completed.status,bytesPresent:false,check:"pending",cleanupReceipt:true}));

    const replacement = await upload("fictional-replacement.pdf", required.document_type);
    assert.equal(replacement.status, 201);
    const replacementRow = (await replacement.json() as any).document;
    const replacementEvent = complianceMessages.find(m => (m.payload as any)?.documentId === replacementRow.id)!;
    assert.ok(replacementEvent);
    await invoke(() => worker.queue(batch(complianceQueue, replacementEvent), env));
    assert.equal((await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`)[0].result, "pass");
    failStorageDelete = true;
    const pending = await remove(replacementRow.id);
    assert.equal(pending.status, 202);
    assert.equal((await pending.json() as any).storageCleanup, "pending");
    assert.equal(docs.objects.has(replacementRow.file_path), true);
    assert.equal((await download(replacementRow.id)).status, 404);
    assert.equal((await sql`SELECT result FROM compliance_checks WHERE id=${required.check_id}`)[0].result, "pending");
    assert.ok(Number((await sql`SELECT compliance_score FROM loans WHERE id=${loan.id}`)[0].compliance_score) < Number(scoreBefore));
    const [pendingReceipt] = await sql`SELECT metadata FROM loan_timeline WHERE loan_id=${loan.id} AND event_type='document.deleted' AND metadata->>'documentId'=${replacementRow.id}`;
    assert.equal(pendingReceipt.metadata.storageKey, replacementRow.file_path);
    assert.equal(pendingReceipt.metadata.storageCleanup, "pending");
    const [noFalseCompletion] = await sql`SELECT count(*)::int n FROM loan_timeline WHERE loan_id=${loan.id} AND event_type='document.storage_cleanup_completed' AND metadata->>'documentId'=${replacementRow.id}`;
    assert.equal(noFalseCompletion.n, 0);
    console.log(JSON.stringify({case:"delete-storage-outage",http:pending.status,bytesPresent:true,check:"pending",recoveryReceipt:true}));
    const timelineResponse = await request("/loans/" + loan.id + "/timeline", undefined, cedar);
    assert.equal(timelineResponse.status, 200);
    const timelineBody = await timelineResponse.json() as any;
    const removalEvent = timelineBody.events.find((e: any) => e.event_type === "document.deleted" && e.metadata?.documentId === replacementRow.id);
    assert.equal(removalEvent.metadata.storageCleanup, "pending");
    assert.equal(removalEvent.metadata.storageKey, undefined);
    assert.equal((await request("/loans/" + loan.id + "/timeline", undefined, elm)).status, 404);
    const packet = await request("/evidence-packets/loan/" + loan.id, { includeDocuments: true }, cedar);
    assert.equal(packet.status, 201);
    const packetBody = await packet.json() as any;
    assert.ok(JSON.stringify(packetBody.packet).includes(replacementRow.id));
    assert.ok(!JSON.stringify(packetBody.packet).includes(replacementRow.file_path));
    for (const format of ["json", "html"]) {
      const artifact = await request("/evidence-packets/" + packetBody.record.id + "/download?format=" + format, undefined, cedar);
      assert.equal(artifact.status, 200);
      assert.ok(!(await artifact.text()).includes(replacementRow.file_path));
    }
    const legacy = await request("/reports/evidence-packet", {loanId: loan.id}, cedar);
    assert.equal(legacy.status, 201);
    assert.ok(!(await legacy.text()).includes(replacementRow.file_path));
    console.log(JSON.stringify({case:"receipt-visibility",timeline:true,packetJson:true,packetHtml:true,legacyExport:true,internalKeyHidden:true,otherBrokerageDenied:true}));
    await awaitAppSessionsAtMost(0);
    console.log("PASS: rollback, successful deletion, late queue replay, storage outage and tenant isolation on disposable PostgreSQL.");
  } finally { await sql.end(); }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
