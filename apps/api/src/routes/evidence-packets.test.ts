import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { SignJWT } from "jose";
import type { Env } from "../env";
import { authMiddleware } from "../middleware/auth";
import { createMockEnv } from "../__tests__/helpers";
import { evidencePacketRoutes } from "./evidence-packets";

const state = {
  loans: [] as any[],
  company: { name: "Acme", nmls_id: "111", entity_type: "lender", license_states: ["TX"], primary_contact: "Casey", primary_email: "casey@x.com" } as any,
  packets: [] as any[],
  failedInserts: [] as any[],
  failRules: false,
  pairedFixture: false,
};

function reset() {
  state.loans = [{ id: "loan-1", company_id: "company-1", loan_number: "TX-1", borrower_first_name: "Sam", borrower_last_name: "Lee", property_state: "TX", loan_purpose: "purchase", loan_product: "conventional", loan_type: "fixed", lien_position: "first", occupancy_type: "primary", status: "processing", application_date: "2026-01-15", texas_cashout_type: "none", originator_nmls_id: "123", lender_name: "BankCo", lender_nmls_id: "999", compliance_score: 82 }];
  state.company = { name: "Acme", nmls_id: "111", entity_type: "lender", license_states: ["TX"], primary_contact: "Casey", primary_email: "casey@x.com" };
  state.packets = [];
  state.failedInserts = [];
  state.failRules = false;
  state.pairedFixture = false;
}

function makeSql() {
  const fn = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();

    if (state.failRules && q.includes("FROM state_rules")) throw new Error("boom");

    // Loan lookup
    if (q.includes("FROM loans l LEFT JOIN users u")) {
      const [loanId, companyId] = values;
      return state.loans.filter((l) => l.id === loanId && l.company_id === companyId);
    }
    if (q.includes("FROM companies WHERE id = ?")) return [state.company];
    if (q.includes("FROM state_rules")) return [{ n: 1 }];
    if (q.includes("FROM compliance_checks cc")) return state.pairedFixture ? [{documentType:"disclosure", displayName:"Fictional required disclosure", isMandatory:true, pipelineStage:"processing", result:"pass", rule:"Synthetic rule", citation:"FIXTURE-CITATION-271"}] : [];
    if (q.includes("FROM loan_documents")) {
      if (!state.pairedFixture) return [];
      const documents = [
        { id: "demo-v2", documentType: "disclosure", fileName: "fictional-expired-v2.pdf", status: "expired", version: 2 },
        { id: "demo-v1", documentType: "disclosure", fileName: "fictional-valid-v1.pdf", status: "uploaded", version: 1 },
      ];
      return q.includes("file_name") ? documents : documents.map(({ documentType, status }) => ({ documentType, status }));
    }
    if (q.includes("FROM loan_tasks")) return [];
    if (q.includes("FROM loan_timeline")) return [];
    if (q.includes("FROM compliance_programs")) return [];
    if (q.includes("FROM reporting_deadlines")) return [];
    if (q.includes("FROM report_exports")) return [];
    if (q.includes("FROM loans WHERE company_id")) return [{ n: 0 }];

    // Reservation represents one durable request, including retries.
    if (q.includes("INSERT INTO evidence_packets")) {
      const [company_id, generated_by, request_id, packet_key, packet_type, title, scope] = values;
      if (!state.packets.some(p => p.company_id === company_id && p.generated_by === generated_by && p.request_id === request_id))
        state.packets.push({ id: crypto.randomUUID(), company_id, generated_by, request_id, packet_key, packet_type, title, scope, status: "generating" });
      return [];
    }
    if (q.includes("FOR UPDATE") && q.includes("FROM evidence_packets")) {
      const [scope, packetType, companyId, actor, requestId] = values;
      return state.packets.filter(p => p.company_id === companyId && p.generated_by === actor && p.request_id === requestId)
        .map(p => ({ ...p, matches: JSON.stringify(p.scope) === JSON.stringify(scope) && p.packet_type === packetType }));
    }
    if (q.includes("UPDATE evidence_packets SET title")) {
      const [title, r2_key_json, r2_key_html, generated_at, row_count, warning_count, blocker_count, hash, metadata, id, companyId] = values;
      const row = state.packets.find(p => p.id === id && p.company_id === companyId);
      Object.assign(row, { title, r2_key_json, r2_key_html, generated_at, row_count, warning_count, blocker_count, hash, metadata, status: "generated" });
      return [{ id, packet_key: row.packet_key, packet_type: row.packet_type, title, status: row.status, generated_at, warning_count, blocker_count }];
    }
    if (q.includes("UPDATE evidence_packets SET status = 'failed'")) {
      const [title, id, companyId] = values;
      const row = state.packets.find(p => p.id === id && p.company_id === companyId && ["generating","failed"].includes(p.status));
      if (!row) return [];
      Object.assign(row, { title, status: "failed" });
      state.failedInserts.push(values);
      return [{ id }];
    }
    if (q.includes("INSERT INTO event_outbox")) return [{ id: "outbox-receipt" }];
    // List
    if (q.includes("FROM evidence_packets WHERE company_id = ? AND status <> 'deleted'")) {
      const companyId = values[0];
      return state.packets.filter((p) => p.company_id === companyId && p.status !== "deleted");
    }
    // Get by id
    if (q.includes("SELECT * FROM evidence_packets WHERE id = ?")) {
      const [id, companyId] = values;
      return state.packets.filter((p) => p.id === id && p.company_id === companyId && p.status !== "deleted");
    }
    // Download lookup
    if (q.includes("SELECT id, packet_type, status, r2_key_json, r2_key_html FROM evidence_packets")) {
      const [id, companyId] = values;
      return state.packets.filter((p) => p.id === id && p.company_id === companyId);
    }
    // Delete
    if (q.includes("UPDATE evidence_packets SET status = 'deleted'")) {
      const [id, companyId] = values;
      const p = state.packets.find((x) => x.id === id && x.company_id === companyId && x.status !== "deleted");
      if (!p) return [];
      p.status = "deleted";
      return [{ id: p.id }];
    }
    return [];
  };
  (fn as any).json = (x: any) => x;
  (fn as any).begin = async (cb: any) => cb(fn);
  return fn;
}

vi.mock("postgres", () => ({ default: vi.fn(() => makeSql()) }));

const SECRET = "test-secret-key-for-unit-tests-only-32chars!";
async function token(role: string, companyId = "company-1") {
  return new SignJWT({ companyId, email: `${role}@x.com`, role, nmlsId: null })
    .setSubject(`${role}-user`).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}
function app() {
  const a = new Hono<{ Bindings: Env }>();
  a.use("/api/v1/*", authMiddleware);
  a.route("/api/v1/evidence-packets", evidencePacketRoutes);
  return a;
}
const json = async (role: string, companyId = "company-1") => ({ Authorization: `Bearer ${await token(role, companyId)}`, "Content-Type": "application/json" });
async function listKeys(env: Env) { const res = await (env.EXPORTS as any).list(); return res.objects.map((o: any) => o.key); }

beforeEach(reset);

async function generateLoan(env: Env, role = "company_admin", companyId = "company-1") {
  return app().request("/api/v1/evidence-packets/loan/loan-1", { method: "POST", headers: await json(role, companyId), body: "{}" }, env);
}

describe("evidence-packets — generation capability + scoping", () => {
  it("loan packet requires generate capability", async () => {
    const res = await generateLoan(createMockEnv(), "read_only");
    expect(res.status).toBe(403);
  });
  it("loan packet is company-scoped (other company → 404)", async () => {
    const res = await generateLoan(createMockEnv(), "company_admin", "company-2");
    expect(res.status).toBe(404);
  });
  it("program packet requires generate capability", async () => {
    const res = await app().request("/api/v1/evidence-packets/programs", { method: "POST", headers: await json("read_only"), body: "{}" }, createMockEnv());
    expect(res.status).toBe(403);
  });
  it("reporting packet requires generate capability", async () => {
    const res = await app().request("/api/v1/evidence-packets/reporting", { method: "POST", headers: await json("read_only"), body: "{}" }, createMockEnv());
    expect(res.status).toBe(403);
  });
  it("examination packet requires generate capability", async () => {
    const res = await app().request("/api/v1/evidence-packets/examination", { method: "POST", headers: await json("read_only"), body: "{}" }, createMockEnv());
    expect(res.status).toBe(403);
  });
});

describe("evidence-packets — generate + storage", () => {
  it("generates a loan packet and stores JSON + HTML at the expected R2 key", async () => {
    const env = createMockEnv();
    const res = await generateLoan(env);
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.packet.packetKey).toBe("loan_evidence_packet");
    const keys = await listKeys(env);
    expect(keys.some((k: string) => k.startsWith("exports/company-1/evidence-packets/loan/") && k.endsWith(".json"))).toBe(true);
    expect(keys.some((k: string) => k.endsWith(".html"))).toBe(true);
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "evidence_packet.generated")).toBe(true);
  });

  it("records a failed packet + audit when generation throws", async () => {
    state.failRules = true;
    const env = createMockEnv();
    const res = await generateLoan(env);
    expect(res.status).toBe(500);
    expect(state.failedInserts.length).toBe(1);
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "evidence_packet.failed")).toBe(true);
  });
});

describe("evidence-packets — history / download / delete", () => {
  it("history only returns the current company's non-deleted packets", async () => {
    const env = createMockEnv();
    await generateLoan(env);
    const res = await app().request("/api/v1/evidence-packets", { headers: await json("read_only") }, env);
    const body = await res.json() as any;
    expect(body.packets).toHaveLength(1);
    // a different company sees none
    const res2 = await app().request("/api/v1/evidence-packets", { headers: await json("read_only", "company-2") }, env);
    expect(((await res2.json()) as any).packets).toHaveLength(0);
  });

  it("downloads JSON and HTML and emits a download audit event", async () => {
    const env = createMockEnv();
    const gen = await (await generateLoan(env)).json() as any;
    const id = gen.record.id;

    const jres = await app().request(`/api/v1/evidence-packets/${id}/download?format=json`, { headers: await json("read_only") }, env);
    expect(jres.status).toBe(200);
    expect(jres.headers.get("content-type")).toContain("application/json");

    const hres = await app().request(`/api/v1/evidence-packets/${id}/download?format=html`, { headers: await json("read_only") }, env);
    expect(hres.status).toBe(200);
    expect(hres.headers.get("content-type")).toContain("text/html");

    expect((env.AUDIT_QUEUE as any).messages.filter((m: any) => m.type === "evidence_packet.downloaded").length).toBe(2);
  });

  it("soft-deletes a packet and then refuses to download it", async () => {
    const env = createMockEnv();
    const gen = await (await generateLoan(env)).json() as any;
    const id = gen.record.id;

    const del = await app().request(`/api/v1/evidence-packets/${id}`, { method: "DELETE", headers: await json("company_admin") }, env);
    expect(del.status).toBe(200);
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "evidence_packet.deleted")).toBe(true);

    const dl = await app().request(`/api/v1/evidence-packets/${id}/download?format=json`, { headers: await json("read_only") }, env);
    expect(dl.status).toBe(404);
  });
});

function createStreamingExportEnv() {
  const env = createMockEnv();
  // The shared R2 fixture exposes text but has an inert response stream.
  // Stream the stored bytes here to exercise the actual download route.
  const getExport = env.EXPORTS.get.bind(env.EXPORTS);
  vi.spyOn(env.EXPORTS, "get").mockImplementation(async (key) => {
    const entry = await getExport(key);
    if (!entry) return null;
    const bytes = new Uint8Array(await entry.arrayBuffer());
    return Object.assign(entry, { body: new ReadableStream({ start(controller) {
      controller.enqueue(bytes);
      controller.close();
    } }) });
  });
  return env;
}

it("keeps an expired required document blocking in both downloadable formats when inventory is excluded", async () => {
  state.pairedFixture = true;
  const env = createStreamingExportEnv();
  const a = app();
  const vals = [];
  for (const includeDocuments of [true, false]) {
    const created = await a.request("/api/v1/evidence-packets/loan/loan-1", { method:"POST", headers: await json("company_admin"), body:JSON.stringify({includeDocuments,includeAuditTrail:false,includeRegulatorySources:true}) }, env);
    expect(created.status).toBe(201);
    const body = await created.json() as any;
    const downloaded = await a.request(`/api/v1/evidence-packets/${body.record.id}/download?format=json`, {headers:await json("company_admin")}, env);
    const html = await a.request(`/api/v1/evidence-packets/${body.record.id}/download?format=html`, {headers:await json("company_admin")}, env);
    expect(downloaded.status).toBe(200);
    expect(html.status).toBe(200);
    const p = await downloaded.json() as any;
    const h = await html.text();
    const section = (key: string) => p.sections.find((o: any) => o.key===key);
    expect(section("loan_summary").items[0]).toMatchObject({ id: "loan-1", loanNumber: "TX-1" });
    expect(p.blockers.map((item: any) => item.code)).toEqual(["invalid_document", "loan_gate_blocked"]);
    expect(h).toContain("Stage gate is blocked: Fictional required disclosure");
    expect(h).toContain("<strong>Status:</strong> critical");
    expect(h).toContain("TX-1");
    expect(p.summary.status).toBe(body.packet.summary.status);
    vals.push({includeDocuments, checklist:section("checklist").items[0].status, ready:section("stage_gate").items[0].canAdvance, overall:p.summary.status, blockers:p.summary.blockerCount, items:section("documents").items.length, htmlShowsDocument:h.includes("fictional-expired-v2.pdf"), htmlShowsInvalid:h.includes("invalid_document") || h.includes("invalid/rejected/expired")});
  }
  expect(vals[0]).toMatchObject({checklist:"invalid",ready:false,overall:"critical",items:2,htmlShowsDocument:true,htmlShowsInvalid:true});
  expect(vals[1]).toMatchObject({checklist:"invalid",ready:false,overall:"critical",blockers:2,items:0,htmlShowsDocument:false,htmlShowsInvalid:true});
});


it("honors the loan packet regulatory sources switch in downloaded JSON and HTML without changing blockers", async () => {
  state.pairedFixture = true;
  const env = createStreamingExportEnv();
  const a = app();
  const headers = await json("company_admin");
  for (const includeRegulatorySources of [true, false]) {
    const generated = await a.request("/api/v1/evidence-packets/loan/loan-1", {
      method: "POST",
      headers,
      body: JSON.stringify({ includeRegulatorySources, includeDocuments: false, includeAuditTrail: false }),
    }, env);
    expect(generated.status).toBe(201);
    const { record } = await generated.json() as any;
    for (const format of ["json", "html"]) {
      const download = await a.request(`/api/v1/evidence-packets/${record.id}/download?format=${format}`, { headers }, env);
      expect(download.status).toBe(200);
      const contents = await download.text();
      expect(contents.includes("FIXTURE-CITATION-271")).toBe(includeRegulatorySources);
      expect(contents).toContain("TX-1");
      if (format === "json") {
        const packet = JSON.parse(contents);
        expect(packet.summary).toMatchObject({ status: "critical", blockerCount: 2 });
        expect(packet.scope.includeRegulatorySources).toBe(includeRegulatorySources);
      } else {
        expect(contents).toContain("<strong>Status:</strong> critical");
        expect(contents).toContain("Stage gate is blocked: Fictional required disclosure");
      }
    }
  }
});

it("recovers the same reserved packet after partial storage failure and after an ambiguous response", async () => {
  const env = createStreamingExportEnv();
  const a = app();
  const requestId = crypto.randomUUID();
  const headers = await json("company_admin");
  const send = (body: object) => a.request("/api/v1/evidence-packets/loan/loan-1", { method: "POST", headers, body: JSON.stringify(body) }, env);
  const put = env.EXPORTS.put.bind(env.EXPORTS);
  const fail = vi.spyOn(env.EXPORTS, "put").mockImplementation(async (...args: any[]) => {
    if (String(args[0]).endsWith(".html")) throw new Error("HTML write failed");
    return (put as any)(...args);
  });
  expect((await send({ requestId })).status).toBe(500);
  expect(await listKeys(env)).toEqual([]);
  expect(state.packets).toHaveLength(1);
  const id = state.packets[0].id;
  expect(state.packets[0].status).toBe("failed");
  fail.mockRestore();
  vi.spyOn(env.AUDIT_QUEUE, "send").mockRejectedValueOnce(new Error("Audit queue unavailable"));
  const generated = await send({ requestId });
  expect(generated.status).toBe(201);
  const first = await generated.json() as any;
  expect(first.record.id).toBe(id);
  expect(state.packets).toHaveLength(1);
  const keys = await listKeys(env);
  expect(keys).toHaveLength(2);
  const replay = await send({ requestId });
  expect(replay.status).toBe(201);
  expect((await replay.json() as any).packet).toEqual(first.packet);
  expect(await listKeys(env)).toEqual(keys);
  expect((await send({ requestId, includeDocuments: false })).status).toBe(409);
  expect(state.packets).toHaveLength(1);
  expect((await send({ requestId: crypto.randomUUID() })).status).toBe(201);
  expect(state.packets).toHaveLength(2);
});
