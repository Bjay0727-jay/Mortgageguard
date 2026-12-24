import { Hono } from "hono";
import postgres from "postgres";
import type { Env } from "../env";
import { requireCapability } from "../middleware/auth";
import { calculateAndStoreScore, publishScoreCache, syncDocumentChecks } from "../services/compliance-engine";
import {
  ALLOWED_DOCUMENT_MIME_TYPES,
  buildDocumentKey,
  detectMimeType,
  MAX_DOCUMENT_UPLOAD_BYTES,
  sanitizeFilename,
} from "../lib/documents";

export const documentRoutes = new Hono<{ Bindings: Env }>();

function auditBase(c: any, user: any, loanId: string) {
  return {
    entityType: "loan" as const,
    entityId: loanId,
    companyId: user.companyId,
    userId: user.userId,
    ipAddress: c.req.header("cf-connecting-ip") || "unknown",
    timestamp: new Date().toISOString(),
  };
}

documentRoutes.post("/upload/:loanId", requireCapability("uploadLoanDocument"), async (c) => {
  const user = c.get("user");
  const loanId = c.req.param("loanId");
  const sql = postgres(c.env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });
  const [loan] = await sql`SELECT id FROM loans WHERE id = ${loanId} AND company_id = ${user.companyId}`;
  if (!loan) return c.json({ error: "Loan not found" }, 404);

  const formData = await c.req.formData();
  const file = formData.get("file") as unknown as File;
  const documentType = formData.get("documentType") as unknown as string;
  if (!file || !documentType) return c.json({ error: "file and documentType required" }, 400);
  if (file.size > MAX_DOCUMENT_UPLOAD_BYTES) {
    return c.json({ error: `File exceeds ${Math.floor(MAX_DOCUMENT_UPLOAD_BYTES / 1024 / 1024)}MB upload limit` }, 413);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const detectedMimeType = detectMimeType(bytes, file.type);
  if (!detectedMimeType || !ALLOWED_DOCUMENT_MIME_TYPES.includes(detectedMimeType)) {
    return c.json({ error: "Unsupported file type. Upload PDF, DOCX, PNG, JPG, or JPEG." }, 415);
  }

  const safeFileName = sanitizeFilename(file.name);
  const [existing] = await sql`
    SELECT id, file_path FROM loan_documents
    WHERE loan_id = ${loanId} AND document_type = ${documentType}
    ORDER BY uploaded_at DESC
    LIMIT 1`;

  const key = buildDocumentKey({
    companyId: user.companyId,
    loanId,
    documentType,
    filename: safeFileName,
    mimeType: detectedMimeType,
  });
  await c.env.DOCUMENTS.put(key, bytes, { httpMetadata: { contentType: detectedMimeType } });

  // Replacement semantics (Option B): we keep prior rows untouched and insert a
  // fresh row with a valid 'uploaded' status. Gate evaluation only counts the
  // LATEST document per type (see computeGateSatisfaction), so the new upload
  // supersedes the old one for gating without mutating history. Status is set
  // explicitly (rather than relying on the column default) so a freshly uploaded
  // document always satisfies the gate's valid-status filter.
  const [doc] = await sql`
    INSERT INTO loan_documents (loan_id, document_type, file_name, file_path, file_size, mime_type, status, uploaded_by)
    VALUES (${loanId}, ${documentType}, ${safeFileName}, ${key}, ${file.size}, ${detectedMimeType}, 'uploaded', ${user.userId})
    RETURNING *`;

  const auditType = existing ? "document.replaced" : "document.uploaded";
  await c.env.COMPLIANCE_QUEUE.send({ type: auditType, loanId, companyId: user.companyId, payload: { documentType, documentId: doc.id, replacedDocumentId: existing?.id || null }, timestamp: new Date().toISOString() });
  await c.env.AUDIT_QUEUE.send({
    type: auditType,
    ...auditBase(c, user, loanId),
    action: existing ? "replace_document" : "upload_document",
    details: { documentType, documentId: doc.id, replacedDocumentId: existing?.id || null, fileName: safeFileName, fileSize: file.size, mimeType: detectedMimeType },
  });

  return c.json({ document: doc, replacedDocumentId: existing?.id || null }, existing ? 200 : 201);
});

documentRoutes.get("/:loanId", async (c) => {
  const user = c.get("user");
  const loanId = c.req.param("loanId");
  const limit = Math.min(parseInt(c.req.query("limit") || "50"), 100);
  const offset = parseInt(c.req.query("offset") || "0");
  const sql = postgres(c.env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

  const [loan] = await sql`SELECT id FROM loans WHERE id = ${loanId} AND company_id = ${user.companyId}`;
  if (!loan) return c.json({ error: "Loan not found" }, 404);

  const docs = await sql`
    SELECT * FROM loan_documents
    WHERE loan_id = ${loanId}
    ORDER BY uploaded_at DESC
    LIMIT ${limit} OFFSET ${offset}
  `;
  const [{ total }] = await sql`SELECT COUNT(*) as total FROM loan_documents WHERE loan_id = ${loanId}`;

  return c.json({ documents: docs, pagination: { total: Number(total), limit, offset } });
});

documentRoutes.get("/:loanId/:docId/download", async (c) => {
  const user = c.get("user");
  const loanId = c.req.param("loanId");
  const docId = c.req.param("docId");
  const sql = postgres(c.env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });
  const [doc] = await sql`SELECT ld.* FROM loan_documents ld JOIN loans l ON l.id = ld.loan_id WHERE ld.id = ${docId} AND ld.loan_id = ${loanId} AND l.company_id = ${user.companyId}`;
  if (!doc) return c.json({ error: "Document not found" }, 404);

  const obj = await c.env.DOCUMENTS.get(doc.file_path);
  if (!obj) return c.json({ error: "File not found in storage" }, 404);

  await c.env.AUDIT_QUEUE.send({
    type: "document.downloaded",
    ...auditBase(c, user, loanId),
    action: "download_document",
    details: { documentId: doc.id, documentType: doc.document_type, fileName: doc.file_name },
  });

  return new Response(obj.body, { headers: { "Content-Type": doc.mime_type || "application/octet-stream", "Content-Disposition": `attachment; filename="${sanitizeFilename(doc.file_name)}"` } });
});

documentRoutes.delete("/:loanId/:docId", requireCapability("deleteLoanDocument"), async (c) => {
  const user = c.get("user");
  const loanId = c.req.param("loanId");
  const docId = c.req.param("docId");
  const sql = postgres(c.env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });
  try {
    // Authorize and lock the record in the same transaction that removes it.
    // If the transaction fails (or its outcome is uncertain), never delete bytes.
    const removal = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const [doc] = await tx`SELECT ld.* FROM loan_documents ld JOIN loans l ON l.id = ld.loan_id
        WHERE ld.id = ${docId} AND ld.loan_id = ${loanId} AND l.company_id = ${user.companyId}
        FOR UPDATE OF ld, l`;
      if (!doc) return null;
      await tx`DELETE FROM loan_documents WHERE id = ${docId} AND loan_id = ${loanId}`;
      await syncDocumentChecks(tx, loanId);
      const score = await calculateAndStoreScore(tx, loanId);

      // Durable, tenant-scoped recovery receipt before any object deletion.
      // A pending receipt means the bytes have not been confirmed removed.
      const details = {
        documentId: doc.id, documentType: doc.document_type, fileName: doc.file_name,
        storageKey: doc.file_path, storageCleanup: doc.file_path ? "pending" : "not_required",
        ipAddress: auditBase(c, user, loanId).ipAddress,
      };
      await tx`INSERT INTO loan_timeline (loan_id, event_type, description, metadata, performed_by)
        VALUES (${loanId}, 'document.deleted', 'delete_document', ${tx.json(details)}, ${user.userId})`;
      return { doc, score };
    });
    if (!removal) return c.json({ error: "Document not found" }, 404);
    const { doc, score } = removal;

    // The database is now authoritative; a cache outage must not turn a
    // committed removal into a false failed-delete response.
    const cache = await Promise.allSettled([
      publishScoreCache(c.env, loanId, score),
      c.env.RULE_CACHE.delete(`checklist:${loanId}`),
    ]);
    if (cache.some((result) => result.status === "rejected")) {
      console.error("Document removal committed; cache refresh incomplete", docId);
    }

    if (!doc.file_path) return c.json({ success: true, storageCleanup: "not_required" });
    try {
      await c.env.DOCUMENTS.delete(doc.file_path);
      // Keep the initial receipt immutable and record the confirmed cleanup.
      const details = { documentId: doc.id, storageCleanup: "completed" };
      await sql`INSERT INTO loan_timeline (loan_id, event_type, description, metadata, performed_by)
        VALUES (${loanId}, 'document.storage_cleanup_completed', 'delete_document_storage', ${sql.json(details)}, ${user.userId})`;
      return c.json({ success: true, storageCleanup: "completed" });
    } catch {
      // The object or confirmation may have failed. It no longer counts toward
      // the loan, and the original recovery receipt retains the exact key.
      console.error("Document removal committed; storage cleanup unconfirmed", docId);
      return c.json({
        success: true, storageCleanup: "pending",
        message: "Document removed from the loan. Storage cleanup is not confirmed.",
      }, 202);
    }
  } finally {
    await sql.end();
  }
});
