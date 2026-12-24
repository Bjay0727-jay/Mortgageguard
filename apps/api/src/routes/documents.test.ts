import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { SignJWT } from "jose";
import type { Env } from "../env";
import { authMiddleware } from "../middleware/auth";
import { createMockEnv } from "../__tests__/helpers";
import { documentRoutes } from "./documents";
import { loanRoutes } from "./loans";

vi.mock("../services/compliance-engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/compliance-engine")>();
  return {
    ...actual,
    generateChecklist: vi.fn(async () => [
      {
        documentType: "initial_disclosure",
        displayName: "Initial Disclosure Package",
        isMandatory: true,
        weight: 3,
        pipelineStage: "application",
        source: "federal",
      },
    ]),
  };
});

const state = {
  loans: [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "purchase", loan_product: "conventional" }],
  documents: [] as any[],
  receipts: [] as any[],
  timeline: [] as any[],
  failCommit: false,
};

vi.mock("postgres", () => ({
  default: vi.fn(() => {
    const sql = async (strings: TemplateStringsArray, ...values: any[]) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();

    if (query.includes("SELECT id FROM loans WHERE id = ? AND company_id = ?")) {
      return state.loans.filter((loan) => loan.id === values[0] && loan.company_id === values[1]).map((loan) => ({ id: loan.id }));
    }

    if (query.includes("SELECT * FROM loans WHERE id = ? AND company_id = ?")) {
      return state.loans.filter((loan) => loan.id === values[0] && loan.company_id === values[1]);
    }

    if (query.includes("SELECT id FROM loan_documents WHERE loan_id")) {
      const [loanId, documentType] = values;
      return state.documents
        .filter((doc) => doc.loan_id === loanId && doc.document_type === documentType)
        .sort((a, b) => String(b.uploaded_at).localeCompare(String(a.uploaded_at)))
        .slice(0, 1)
        .map((doc) => ({ id: doc.id, file_path: doc.file_path }));
    }

    if (query.includes("SELECT * FROM loan_document_uploads WHERE loan_id")) {
      return state.receipts.filter(r => r.loan_id === values[0] && r.actor_id === values[1] && r.request_id === values[2]);
    }
    if (query.includes("INSERT INTO loan_document_uploads")) {
      const [loan_id, actor_id, request_id, fingerprint, storage_key] = values;
      const receipt = { id: `doc-${state.receipts.length + 1}`, loan_id, actor_id, request_id, fingerprint, storage_key, completed_at: null };
      state.receipts.push(receipt);
      return [receipt];
    }
    if (query.includes("SELECT * FROM loan_document_uploads WHERE id")) {
      return state.receipts.filter(r => r.id === values[0] && r.loan_id === values[1] && r.actor_id === values[2]);
    }
    if (query.includes("UPDATE loan_document_uploads")) {
      const r = state.receipts.find(r => r.id === values[1]);
      r.completed_at = new Date().toISOString();
      r.replaced_document_id = values[0];
      return [];
    }
    if (query.includes("SELECT * FROM loan_documents WHERE id = ? AND loan_id = ?")) {
      return state.documents.filter(doc => doc.id === values[0] && doc.loan_id === values[1]);
    }
    if (query.includes("INSERT INTO loan_documents")) {
      const doc = {
        id: values[0],
        loan_id: values[1],
        document_type: values[2],
        file_name: values[3],
        file_path: values[4],
        file_size: values[5],
        mime_type: values[6],
        uploaded_by: values[7],
        status: "uploaded",
        is_signed: false,
        uploaded_at: new Date(Date.now() + state.documents.length).toISOString(),
      };
      state.documents.push(doc);
      return [doc];
    }

    if (query.includes("SELECT DISTINCT ON (document_type)")) {
      const loanId = values[0];
      const latest = new Map<string, any>();
      for (const doc of state.documents.filter((doc) => doc.loan_id === loanId)) latest.set(doc.document_type, doc);
      return [...latest.values()].map((doc) => ({
        id: doc.id,
        document_type: doc.document_type,
        file_name: doc.file_name,
        file_size: doc.file_size,
        mime_type: doc.mime_type,
        uploaded_by: doc.uploaded_by,
        status: doc.status,
        is_signed: doc.is_signed,
        uploaded_at: doc.uploaded_at,
      }));
    }

    if (query.includes("SELECT ld.* FROM loan_documents")) {
      const docId = values[0];
      const loanId = values[1];
      const companyId = values[2];
      const loan = state.loans.find((loan) => loan.id === loanId && loan.company_id === companyId);
      if (!loan) return [];
      return state.documents.filter((doc) => doc.id === docId && doc.loan_id === loanId);
    }

    if (query.includes("DELETE FROM loan_documents")) {
      const docId = values[0];
      state.documents = state.documents.filter((doc) => doc.id !== docId);
      return [];
    }

    if (query.includes("INSERT INTO loan_timeline")) {
      state.timeline.push({ query, values });
      return [];
    }
    return [];
    };
    return Object.assign(sql, {
      begin: async (fn: (tx: typeof sql) => Promise<unknown>) => {
        const docs = [...state.documents], timeline = [...state.timeline], receipts = state.receipts.map(r => ({ ...r }));
        try {
          const result = await fn(sql);
          if (state.failCommit) throw new Error("synthetic commit failure");
          return result;
        } catch (error) {
          state.documents = docs;
          state.timeline = timeline;
          state.receipts = receipts;
          throw error;
        }
      },
      end: async () => {},
      json: (value: unknown) => value,
    });
  }),
}));

const SECRET = "test-secret-key-for-unit-tests-only-32chars!";

async function makeToken(role = "processor", companyId = "company-1") {
  return new SignJWT({ companyId, email: `${role}@example.com`, role, nmlsId: null })
    .setSubject(`${role}-user`)
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(new TextEncoder().encode(SECRET));
}

function createApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.use("/api/v1/*", authMiddleware);
  app.route("/api/v1/documents", documentRoutes);
  app.route("/api/v1/loans", loanRoutes);
  return app;
}

function pdfFile(name = "Unsafe Name!.pdf", sizePadding = "") {
  return new File([`%PDF-1.4\n${sizePadding}`], name, { type: "application/pdf" });
}

async function upload(app: Hono<{ Bindings: Env }>, env: Env, token: string, file: File, documentType = "initial_disclosure", requestId?: string) {
  const fd = new FormData();
  fd.append("file", file);
  fd.append("documentType", documentType);
  if (requestId) fd.append("requestId", requestId);
  return app.request("/api/v1/documents/upload/loan-1", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: fd }, env);
}

describe("document routes", () => {
  beforeEach(() => {
    state.loans = [{ id: "loan-1", company_id: "company-1", property_state: "TX", loan_type: "fixed", loan_purpose: "purchase", loan_product: "conventional" }];
    state.documents = [];
    state.receipts = [];
    state.timeline = [];
    state.failCommit = false;
  });

  it("upload valid file succeeds", async () => {
    const app = createApp();
    const env = createMockEnv();
    const res = await upload(app, env, await makeToken(), pdfFile());
    expect(res.status).toBe(201);
    const body = await res.json() as any;
    expect(body.document.file_name).toBe("Unsafe-Name-.pdf");
    expect(body.document.mime_type).toBe("application/pdf");
    expect(state.documents).toHaveLength(1);
  });

  it("replays a completed request without a second document, object or audit write", async () => {
    const app = createApp(), env = createMockEnv(), token = await makeToken();
    const requestId = crypto.randomUUID();
    const put = vi.spyOn(env.DOCUMENTS, "put");
    vi.spyOn(env.COMPLIANCE_QUEUE, "send").mockRejectedValue(new Error("synthetic queue outage"));
    vi.spyOn(env.AUDIT_QUEUE, "send").mockRejectedValue(new Error("synthetic audit outage"));
    const first = await upload(app, env, token, pdfFile(), "initial_disclosure", requestId);
    expect(first.status).toBe(201);
    const repeated = await upload(app, env, token, pdfFile(), "initial_disclosure", requestId);
    expect(repeated.status).toBe(200);
    expect((await repeated.json() as any).document.id).toBe((await first.json() as any).document.id);
    expect(state.documents).toHaveLength(1);
    expect(state.timeline).toHaveLength(1);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await upload(app, env, token, pdfFile("changed.pdf"), "initial_disclosure", requestId)).status).toBe(409);
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("invalid MIME fails", async () => {
    const app = createApp();
    const env = createMockEnv();
    const file = new File(["hello"], "note.txt", { type: "text/plain" });
    const res = await upload(app, env, await makeToken(), file);
    expect(res.status).toBe(415);
  });

  it("oversized file fails", async () => {
    const app = createApp();
    const env = createMockEnv();
    const file = new File([new Uint8Array(25 * 1024 * 1024 + 1)], "large.pdf", { type: "application/pdf" });
    const res = await upload(app, env, await makeToken(), file);
    expect(res.status).toBe(413);
  });

  it("checklist row updates after upload", async () => {
    const app = createApp();
    const env = createMockEnv();
    const token = await makeToken();
    await upload(app, env, token, pdfFile("initial.pdf"));

    const res = await app.request("/api/v1/loans/loan-1/checklist", { headers: { Authorization: `Bearer ${token}` } }, env);
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.checklist[0]).toMatchObject({
      uploaded: true,
      documentId: "doc-1",
      fileName: "initial.pdf",
      mimeType: "application/pdf",
      uploadedBy: "processor-user",
      status: "uploaded",
    });
  });

  it("unauthorized role cannot upload", async () => {
    const app = createApp();
    const env = createMockEnv();
    const res = await upload(app, env, await makeToken("read_only"), pdfFile());
    expect(res.status).toBe(403);
  });

  it("document download is company-scoped", async () => {
    const app = createApp();
    const env = createMockEnv();
    const token = await makeToken();
    await upload(app, env, token, pdfFile("download.pdf"));

    const otherCompanyToken = await makeToken("processor", "company-2");
    const denied = await app.request("/api/v1/documents/loan-1/doc-1/download", { headers: { Authorization: `Bearer ${otherCompanyToken}` } }, env);
    expect(denied.status).toBe(404);

    const allowed = await app.request("/api/v1/documents/loan-1/doc-1/download", { headers: { Authorization: `Bearer ${token}` } }, env);
    expect(allowed.status).toBe(200);
  });

  it("replacing a document supersedes the prior one for the checklist (latest valid wins)", async () => {
    const app = createApp();
    const env = createMockEnv();
    const token = await makeToken();

    const first = await upload(app, env, token, pdfFile("first.pdf"));
    expect(first.status).toBe(201);

    const second = await upload(app, env, token, pdfFile("second.pdf"));
    expect(second.status).toBe(200); // replacement, not a new create
    const body = await second.json() as any;
    expect(body.replacedDocumentId).toBe("doc-1");
    expect(state.documents).toHaveLength(2);

    // Checklist reflects the latest document; the new upload carries a valid status.
    const checklist = await (await app.request("/api/v1/loans/loan-1/checklist", { headers: { Authorization: `Bearer ${token}` } }, env)).json() as any;
    expect(checklist.checklist[0].documentId).toBe("doc-2");
    expect(checklist.checklist[0].fileName).toBe("second.pdf");
    expect(checklist.checklist[0].status).toBe("uploaded");
  });
  it("does not remove storage bytes when the database transaction fails", async () => {
    const app = createApp();
    const env = createMockEnv();
    const token = await makeToken("company_admin");
    await upload(app, env, token, pdfFile("original.pdf"));
    const key = state.documents[0].file_path;
    const remove = vi.spyOn(env.DOCUMENTS, "delete");
    state.failCommit = true;
    const failed = await app.request("/api/v1/documents/loan-1/doc-1", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }, env);
    expect(failed.status).toBe(500);
    expect(remove).not.toHaveBeenCalled();
    expect(state.documents).toHaveLength(1);
    expect(state.timeline).toHaveLength(1);
    expect(state.timeline[0].values[2]).toBe("document.uploaded");
    expect(await env.DOCUMENTS.head(key)).not.toBeNull();
  });

  it("commits metadata and the recovery receipt before storage deletion", async () => {
    const app = createApp();
    const env = createMockEnv();
    const token = await makeToken("company_admin");
    await upload(app, env, token, pdfFile("original.pdf"));
    const key = state.documents[0].file_path;
    const originalDelete = env.DOCUMENTS.delete.bind(env.DOCUMENTS);
    vi.spyOn(env.DOCUMENTS, "delete").mockImplementation(async (path) => {
      expect(state.documents).toHaveLength(0);
      expect(state.timeline).toHaveLength(2);
      expect(state.timeline[1].query).toContain("document.deleted");
      await originalDelete(path);
    });
    const denied = await app.request("/api/v1/documents/loan-1/doc-1", { method: "DELETE", headers: { Authorization: `Bearer ${await makeToken("company_admin", "company-2")}` } }, env);
    expect(denied.status).toBe(404);
    expect(state.documents).toHaveLength(1);
    const res = await app.request("/api/v1/documents/loan-1/doc-1", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }, env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ success: true, storageCleanup: "completed" });
    expect(state.timeline).toHaveLength(3);
    expect(await env.DOCUMENTS.head(key)).toBeNull();
  });

  it("reports pending cleanup and retains a recovery receipt if object deletion fails", async () => {
    const app = createApp();
    const env = createMockEnv();
    const token = await makeToken("company_admin");
    await upload(app, env, token, pdfFile("original.pdf"));
    const key = state.documents[0].file_path;
    vi.spyOn(env.DOCUMENTS, "delete").mockRejectedValue(new Error("synthetic storage outage"));
    const res = await app.request("/api/v1/documents/loan-1/doc-1", { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }, env);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ success: true, storageCleanup: "pending" });
    expect(state.documents).toHaveLength(0);
    expect(await env.DOCUMENTS.head(key)).not.toBeNull();
    expect(state.timeline).toHaveLength(2);
    expect(state.timeline[1].values[1]).toMatchObject({ documentId: "doc-1", storageKey: key, storageCleanup: "pending" });
  });

});
