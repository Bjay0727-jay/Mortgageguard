import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { SignJWT } from "jose";
import type { Env } from "../env";
import { authMiddleware } from "../middleware/auth";
import { createMockEnv } from "../__tests__/helpers";
import { loanRoutes } from "./loans";

interface State {
  loans: any[];
  rulesDocs: any[]; // generateChecklist join result
  checks: any[];
  docs: any[]; // loan_documents
  tasks: any[];
  entityType: string;
  licenseStates: string[];
  rulesLoaded: boolean;
}
const ACTIVE_ASSIGNEE = "02b118d2-cad2-4ba7-9081-2c9097d07c61";
const UNAVAILABLE_ASSIGNEE = "e05b8cc2-20d2-48f0-b29d-35af6a4d7f64";
const FOREIGN_ASSIGNEE = "e05b8cc2-20d2-48f0-b29d-35af6a4d7f65";
const INACTIVE_ASSIGNEE = "e05b8cc2-20d2-48f0-b29d-35af6a4d7f66";
const staff = [
  { id: ACTIVE_ASSIGNEE, companyId: "company-1", active: true, name: "Local processor" },
  { id: FOREIGN_ASSIGNEE, companyId: "company-2", active: true, name: "Foreign processor" },
  { id: INACTIVE_ASSIGNEE, companyId: "company-1", active: false, name: "Inactive processor" },
];
const state: State = { loans: [], rulesDocs: [], checks: [], docs: [], tasks: [], entityType: "broker", licenseStates: ["TX"], rulesLoaded: false };

vi.mock("postgres", () => ({
  default: vi.fn(() => {
  const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();

    // generateChecklist join
    if (q.includes("FROM required_documents rd JOIN state_rules sr ON sr.id = rd.state_rule_id")) return state.rulesDocs;
    if (q.includes("SELECT entity_type, license_states FROM companies")) return [{ entity_type: state.entityType, license_states: state.licenseStates }];
    if (q.includes("SELECT entity_type FROM companies")) return [{ entity_type: state.entityType }];
    if (q.includes("FROM state_rules WHERE state_code = ? AND is_active = true")) return [{ n: state.rulesLoaded ? 3 : 0 }];
    if (q.includes("SELECT id, name, role FROM users WHERE company_id")) return [{ id: "u-1", name: "Officer", role: "loan_originator" }];

    if (q.includes("SELECT id FROM users WHERE company_id = ? AND is_active = true AND id = ANY(?::uuid[])")) {
      const [companyId, requested] = values;
      return staff.filter((u) => u.companyId === companyId && u.active && requested.includes(u.id)).map((u) => ({ id: u.id }));
    }

    // loan_documents (DISTINCT ON ... checklist enrichment)
    if (q.includes("FROM loan_documents WHERE loan_id")) return state.docs;

    // loans
    if (q.includes("INSERT INTO loans")) {
      const row = {
        id: `loan-${state.loans.length + 1}`, company_id: values[1], status: "application",
        loan_number: values[3], borrower_last_name: values[4], borrower_first_name: values[5],
        property_state: "TX", loan_purpose: "purchase", loan_product: "conventional", loan_type: "fixed",
        lien_position: "first", occupancy_type: "primary", texas_cashout_type: "none",
        application_date: "2026-06-01", originator_nmls_id: "999", loan_originator_name: "Officer",
        compliance_score: 0, closing_date: null,
      };
      state.loans.push(row);
      return [row];
    }
    if (q.includes("UPDATE loans SET transaction_log_status")) return [];
    if (q.includes("UPDATE loans SET") && q.includes("loan_purpose = COALESCE")) {
      const loan = state.loans[0];
      // apply texas cashout / purpose changes passed positionally is complex; tests set directly.
      return [loan];
    }
    if (q.includes("UPDATE loans SET docs_required")) return [];
    if (q.includes("UPDATE loans SET compliance_score")) return [];
    if (q.includes("SELECT * FROM loans WHERE id = ? AND company_id = ? AND is_deleted = false")) {
      const [id, companyId] = values;
      return state.loans.filter((l) => l.id === id && l.company_id === companyId);
    }
    if (q.includes("SELECT * FROM loans WHERE id = ? AND company_id")) {
      const [id, companyId] = values;
      return state.loans.filter((l) => l.id === id && l.company_id === companyId);
    }
    if (q.includes("SELECT id FROM loans WHERE id = ? AND company_id")) {
      const [id, companyId] = values;
      return state.loans.filter((l) => l.id === id && l.company_id === companyId).map((l) => ({ id: l.id }));
    }

    // evaluateGate: rules-derived requirements + waived + loan/company for conditional gating
    if (q.includes("FROM compliance_checks cc JOIN required_documents rd")) return [];
    if (q.includes("required_document_id FROM compliance_checks WHERE loan_id = ? AND result IN ('waived', 'na')")) return [];
    if (q.includes("SELECT property_state, loan_type, loan_purpose, loan_product FROM loans")) return state.loans.filter((l) => l.id === values[0]);
    if (q.includes("SELECT property_state, loan_purpose, loan_product, loan_type, lien_position, texas_cashout_type, company_id FROM loans")) {
      const l = state.loans[0];
      return l ? [{ property_state: l.property_state, loan_purpose: l.loan_purpose, loan_product: l.loan_product, loan_type: l.loan_type, lien_position: l.lien_position, texas_cashout_type: l.texas_cashout_type, company_id: l.company_id }] : [];
    }

    // compliance_checks
    if (q.includes("SELECT id, required_document_id, result FROM compliance_checks")) return state.checks;
    if (q.includes("INSERT INTO compliance_checks")) { state.checks.push({ id: `c-${state.checks.length + 1}`, required_document_id: values[2], result: "pending" }); return []; }
    if (q.includes("UPDATE compliance_checks SET")) return [];

    // loan_tasks
    if (q.includes("INSERT INTO loan_tasks")) {
      // auto insert: (company_id, loan_id, title, task_type, 'open', priority, auto_key, created_by) → autoKey=values[5]
      const isAuto = q.includes("auto_key, created_by");
      const autoKey = isAuto ? values[5] : null;
      if (autoKey && state.tasks.find((t) => t.auto_key === autoKey)) return [];
      const row = { id: `t-${state.tasks.length + 1}`, company_id: values[0], loan_id: values[1], assigned_to: isAuto ? null : values[6], title: values[2], task_type: isAuto ? values[3] : values[4], status: "open", auto_key: autoKey, due_at: null };
      state.tasks.push(row);
      return [row];
    }
    if (q.includes("SELECT id, auto_key FROM loan_tasks")) return state.tasks.filter((t) => t.loan_id === values[0] && t.company_id === values[1] && t.auto_key && !["complete", "canceled"].includes(t.status));
    if (q.includes("SELECT status, due_at FROM loan_tasks")) return state.tasks.map((t) => ({ status: t.status, due_at: t.due_at }));
    if (q.includes("SELECT id, status FROM loan_tasks WHERE id = ?")) {
      const [taskId, loanId, companyId] = values;
      return state.tasks.filter((t) => t.id === taskId && t.loan_id === loanId && t.company_id === companyId).map((t) => ({ id: t.id, status: t.status }));
    }
    if (q.includes("FROM loan_tasks t LEFT JOIN users a")) {
      const [loanId, companyId] = values;
      const scopedJoin = q.includes("a.company_id = t.company_id");
      const scopedList = q.includes("t.company_id = ?");
      return state.tasks.filter((t) => t.loan_id === loanId && (!scopedList || t.company_id === companyId)).map((t) => ({
        ...t, assigned_to_name: staff.find((u) => u.id === t.assigned_to && (!scopedJoin || u.companyId === t.company_id))?.name ?? null,
      }));
    }
    if (q.includes("UPDATE loan_tasks SET status = 'complete'")) return [];
    if (q.includes("UPDATE loan_tasks SET")) {
      const scopedUpdate = q.includes("WHERE id = ? AND loan_id = ? AND company_id = ?");
      const [taskId, loanId, companyId] = scopedUpdate ? values.slice(-3) : values.slice(-1);
      const t = state.tasks.find((x) => x.id === taskId && (!scopedUpdate || (x.loan_id === loanId && x.company_id === companyId)));
      if (t && q.includes("status = COALESCE")) {
        if (values[0] != null) t.status = values[0];
        if (values[2] === null || typeof values[2] === "string") t.assigned_to = values[2];
      }
      return t ? [t] : [];
    }

    if (q.includes("INSERT INTO loan_timeline")) return [];
    return [];
  };
  return Object.assign(sql, { begin: (run: (tx: typeof sql) => unknown) => run(sql), end: async () => {} });
  }),
}));

const SECRET = "test-secret-key-for-unit-tests-only-32chars!";
async function token(role: string, companyId = "company-1") {
  return new SignJWT({ companyId, email: `${role}@x.com`, role, nmlsId: "999" })
    .setSubject(`${role}-user`).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}
const auth = async (role: string) => ({ Authorization: `Bearer ${await token(role)}` });
const jsonHeaders = async (role: string) => ({ ...(await auth(role)), "Content-Type": "application/json" });
function app() {
  const a = new Hono<{ Bindings: Env }>();
  a.use("/api/v1/*", authMiddleware);
  a.route("/api/v1/loans", loanRoutes);
  return a;
}

const validLoan = {
  loanNumber: "LN-1", borrowerFirstName: "Jane", borrowerLastName: "Doe",
  propertyAddress: "1 Main", propertyCity: "Austin", propertyState: "TX", propertyZip: "78701",
  loanPurpose: "purchase", loanProduct: "conventional", loanType: "fixed", lienPosition: "first", occupancyType: "primary",
};

beforeEach(() => {
  state.loans = []; state.rulesDocs = []; state.checks = []; state.docs = []; state.tasks = [];
  state.entityType = "broker"; state.licenseStates = ["TX"]; state.rulesLoaded = false;
});

describe("loan creation", () => {
  it("requires createLoan capability", async () => {
    const res = await app().request("/api/v1/loans", { method: "POST", headers: await jsonHeaders("read_only"), body: JSON.stringify(validLoan) }, createMockEnv());
    expect(res.status).toBe(403);
  });

  it("validates required fields", async () => {
    const res = await app().request("/api/v1/loans", { method: "POST", headers: await jsonHeaders("company_admin"), body: JSON.stringify({ ...validLoan, borrowerFirstName: "" }) }, createMockEnv());
    expect(res.status).toBe(400);
  });

  it("accepts active staff from the current brokerage for both loan assignments", async () => {
    const res = await app().request("/api/v1/loans", {
      method: "POST", headers: await jsonHeaders("company_admin"),
      body: JSON.stringify({ ...validLoan, processorUserId: ACTIVE_ASSIGNEE, complianceOwnerUserId: ACTIVE_ASSIGNEE }),
    }, createMockEnv());
    expect(res.status).toBe(201);
    expect(state.loans).toHaveLength(1);
  });

  it("does not save a loan when a selected assignee is not active in this brokerage", async () => {
    const env = createMockEnv();
    const res = await app().request("/api/v1/loans", {
      method: "POST", headers: await jsonHeaders("company_admin"),
      body: JSON.stringify({ ...validLoan, processorUserId: ACTIVE_ASSIGNEE, complianceOwnerUserId: UNAVAILABLE_ASSIGNEE }),
    }, env);
    expect(res.status).toBe(400);
    expect(state.loans).toHaveLength(0);
    expect((env.COMPLIANCE_QUEUE as any).messages).toHaveLength(0);
  });

  it("does not return another brokerage's compliance score, cached or not", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1" }];
    const env = createMockEnv();
    const other = { Authorization: `Bearer ${await token("company_admin", "company-2")}` };
    expect((await app().request("/api/v1/loans/loan-1/score", { headers: other }, env)).status).toBe(404);
    expect((await app().request("/api/v1/loans/loan-1/score", { headers: await auth("company_admin") }, env)).status).toBe(200);
    expect((await app().request("/api/v1/loans/loan-1/score", { headers: other }, env)).status).toBe(404);
  });

  it("rejects unavailable staff when editing a loan without emitting writes", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1", processor_user_id: ACTIVE_ASSIGNEE }];
    const env = createMockEnv();
    const res = await app().request("/api/v1/loans/loan-1", {
      method: "PATCH", headers: await jsonHeaders("company_admin"),
      body: JSON.stringify({ processorUserId: UNAVAILABLE_ASSIGNEE }),
    }, env);
    expect(res.status).toBe(400);
    expect(state.loans[0].processor_user_id).toBe(ACTIVE_ASSIGNEE);
    expect((env.AUDIT_QUEUE as any).messages).toHaveLength(0);
  });

  it("creates a loan, captures tx-log status, and queues checklist generation", async () => {
    const env = createMockEnv();
    const res = await app().request("/api/v1/loans", { method: "POST", headers: await jsonHeaders("company_admin"), body: JSON.stringify(validLoan) }, env);
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.loan.transaction_log_status).toBeTruthy();
    expect((env.COMPLIANCE_QUEUE as any).messages.some((m: any) => m.type === "loan.created")).toBe(true);
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "loan.created")).toBe(true);
  });
});

describe("checklist conditional merge", () => {
  it("surfaces Texas 50(a)(6) conditional documents even when no rules are seeded", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "refinance", loan_product: "conventional", lien_position: "first", texas_cashout_type: "tx_50a6" }];
    const res = await app().request("/api/v1/loans/loan-1/checklist", { headers: await auth("company_admin") }, createMockEnv());
    const body = await res.json() as any;
    const types = body.checklist.map((i: any) => i.documentType);
    expect(types).toEqual(expect.arrayContaining(["tx_home_equity_disclosure", "tx_fair_market_value_ack", "tx_notice_penalties"]));
  });
});

describe("loan tasks", () => {
  beforeEach(() => {
    state.loans = [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "purchase", loan_product: "conventional", lien_position: "first", texas_cashout_type: "none", application_date: "2026-06-01", status: "application", compliance_score: 0 }];
  });

  it("auto-generates tasks for missing documents and unloaded rules", async () => {
    const res = await app().request("/api/v1/loans/loan-1/tasks", { headers: await auth("company_admin") }, createMockEnv());
    expect(res.status).toBe(200);
    const keys = state.tasks.map((t) => t.auto_key);
    expect(keys).toContain("rules_not_loaded");
    expect(keys.some((k) => k?.startsWith("missing_document:"))).toBe(true);
  });

  it("read_only cannot create a task; admin can", async () => {
    expect((await app().request("/api/v1/loans/loan-1/tasks", { method: "POST", headers: await jsonHeaders("read_only"), body: JSON.stringify({ title: "x" }) }, createMockEnv())).status).toBe(403);
    const res = await app().request("/api/v1/loans/loan-1/tasks", { method: "POST", headers: await jsonHeaders("company_admin"), body: JSON.stringify({ title: "Call borrower", taskType: "borrower_follow_up" }) }, createMockEnv());
    expect(res.status).toBe(201);
  });

  it("rejects foreign, inactive and missing task assignees before writing or auditing", async () => {
    const env = createMockEnv();
    const headers = await jsonHeaders("company_admin");
    state.tasks = [{ id: "t-1", company_id: "company-1", loan_id: "loan-1", status: "open", assigned_to: ACTIVE_ASSIGNEE }];
    for (const assignedTo of [FOREIGN_ASSIGNEE, INACTIVE_ASSIGNEE, UNAVAILABLE_ASSIGNEE]) {
      expect((await app().request("/api/v1/loans/loan-1/tasks", {
        method: "POST", headers, body: JSON.stringify({ title: "Call borrower", assignedTo }),
      }, env)).status).toBe(400);
      expect((await app().request("/api/v1/loans/loan-1/tasks/t-1", {
        method: "PATCH", headers, body: JSON.stringify({ assignedTo }),
      }, env)).status).toBe(400);
    }
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0].assigned_to).toBe(ACTIVE_ASSIGNEE);
    expect((env.AUDIT_QUEUE as any).messages).toHaveLength(0);
  });

  it("allows local assignment, retaining it on an unrelated edit, and explicit clearing", async () => {
    const env = createMockEnv();
    const headers = await jsonHeaders("company_admin");
    const created = await app().request("/api/v1/loans/loan-1/tasks", {
      method: "POST", headers, body: JSON.stringify({ title: "Call borrower", assignedTo: ACTIVE_ASSIGNEE }),
    }, env);
    expect(created.status).toBe(201);
    const task = ((await created.json()) as any).task;
    expect(task.assigned_to).toBe(ACTIVE_ASSIGNEE);
    const path = "/api/v1/loans/loan-1/tasks/" + task.id;
    const edit = await app().request(path, { method: "PATCH", headers, body: JSON.stringify({ priority: "high" }) }, env);
    expect(edit.status).toBe(200);
    expect(((await edit.json()) as any).task.assigned_to).toBe(ACTIVE_ASSIGNEE);
    const clear = await app().request(path, { method: "PATCH", headers, body: JSON.stringify({ assignedTo: null }) }, env);
    expect(clear.status).toBe(200);
    expect(((await clear.json()) as any).task.assigned_to).toBeNull();
    const assign = await app().request(path, { method: "PATCH", headers, body: JSON.stringify({ assignedTo: ACTIVE_ASSIGNEE }) }, env);
    expect(assign.status).toBe(200);
    expect(((await assign.json()) as any).task.assigned_to).toBe(ACTIVE_ASSIGNEE);
  });

  it("never discloses a legacy foreign staff name or another company's task", async () => {
    state.tasks = [
      { id: "t-1", company_id: "company-1", loan_id: "loan-1", status: "open", assigned_to: FOREIGN_ASSIGNEE },
      { id: "t-2", company_id: "company-2", loan_id: "loan-1", status: "open", assigned_to: FOREIGN_ASSIGNEE },
    ];
    const res = await app().request("/api/v1/loans/loan-1/tasks", { headers: await auth("company_admin") }, createMockEnv());
    expect(res.status).toBe(200);
    const tasks = ((await res.json()) as any).tasks;
    expect(tasks.find((t: any) => t.id === "t-1").assigned_to_name).toBeNull();
    expect(tasks.find((t: any) => t.id === "t-2")).toBeUndefined();
    const env = createMockEnv();
    const denied = await app().request("/api/v1/loans/loan-1/tasks/t-2", {
      method: "PATCH", headers: await jsonHeaders("company_admin"), body: JSON.stringify({ assignedTo: ACTIVE_ASSIGNEE }),
    }, env);
    expect(denied.status).toBe(404);
    expect((env.AUDIT_QUEUE as any).messages).toHaveLength(0);
  });

  it("completes a task and emits the completed audit event", async () => {
    state.tasks = [{ id: "t-1", company_id: "company-1", loan_id: "loan-1", status: "open", auto_key: null, due_at: null }];
    const env = createMockEnv();
    const res = await app().request("/api/v1/loans/loan-1/tasks/t-1", { method: "PATCH", headers: await jsonHeaders("company_admin"), body: JSON.stringify({ status: "complete" }) }, env);
    expect(res.status).toBe(200);
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "loan.task_completed")).toBe(true);
  });
});

describe("wizard context + integrity", () => {
  it("returns loan creation context with rule-load status + warnings", async () => {
    const res = await app().request("/api/v1/loans/new/context", { headers: await auth("company_admin") }, createMockEnv());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.licensedStates).toContain("TX");
    expect(body.ruleLoadStatus.TX).toBe(false);
    expect(body.warnings.length).toBeGreaterThan(0);
    expect(body.loanPurposes).toContain("home_equity_50a6");
  });

  it("integrity reports blocked when rules are not loaded", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "purchase", loan_product: "conventional", lien_position: "first", texas_cashout_type: "none", application_date: "2026-06-01", status: "application", compliance_score: 100, closing_date: null }];
    const res = await app().request("/api/v1/loans/loan-1/integrity", { headers: await auth("company_admin") }, createMockEnv());
    const body = await res.json() as any;
    expect(["blocked", "critical", "needs_attention"]).toContain(body.integrity.status);
    expect(body.integrity.nextActions.some((a: any) => a.href === "/setup?step=rules")).toBe(true);
  });
});

describe("stage gate enforces conditional documents", () => {
  it("blocks advancing a TX 50(a)(6) loan to closing until its conditional closing docs are uploaded", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1", status: "underwriting", property_state: "TX", loan_type: "fixed", loan_purpose: "refinance", loan_product: "conventional", lien_position: "first", texas_cashout_type: "tx_50a6" }];
    state.docs = []; // nothing uploaded
    const res = await app().request("/api/v1/loans/loan-1/gate/closing", { headers: await auth("company_admin") }, createMockEnv());
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.canAdvance).toBe(false);
    const unsatisfiedTypes = (body.unsatisfied || []).map((u: any) => u.documentType);
    expect(unsatisfiedTypes).toEqual(expect.arrayContaining(["tx_home_equity_disclosure", "tx_fair_market_value_ack"]));
  });
});

describe("loan update re-resolves rules", () => {
  it("requires updateLoan capability", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "purchase", loan_product: "conventional", lien_position: "first", texas_cashout_type: "none", application_date: "2026-06-01", status: "application" }];
    const res = await app().request("/api/v1/loans/loan-1", { method: "PATCH", headers: await jsonHeaders("read_only"), body: JSON.stringify({ loanType: "arm" }) }, createMockEnv());
    expect(res.status).toBe(403);
  });

  it("emits rules_resolved + updated audit events when a rule-affecting field changes", async () => {
    state.loans = [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "purchase", loan_product: "conventional", lien_position: "first", texas_cashout_type: "none", application_date: "2026-06-01", status: "application", compliance_score: 0 }];
    const env = createMockEnv();
    const res = await app().request("/api/v1/loans/loan-1", { method: "PATCH", headers: await jsonHeaders("company_admin"), body: JSON.stringify({ loanType: "arm" }) }, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ruleChanges).toContain("loanType");
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "loan.rules_resolved")).toBe(true);
    expect((env.AUDIT_QUEUE as any).messages.some((m: any) => m.type === "loan.updated")).toBe(true);
  });
});
