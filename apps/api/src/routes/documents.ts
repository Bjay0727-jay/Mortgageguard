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
  try {
    const [loan] = await sql`SELECT id FROM loans WHERE id = ${loanId} AND company_id = ${user.companyId}`;
    if (!loan) return c.json({ error: "Loan not found" }, 404);

    const formData = await c.req.formData();
    const file = formData.get("file") as unknown as File | string | null;
    const documentType = formData.get("documentType");
    const suppliedRequestId = formData.get("requestId");
    if (!file || typeof file === "string" || typeof documentType !== "string" || !documentType || documentType.length > 100) {
      return c.json({ error: "file and valid documentType required" }, 400);
    }
    if (suppliedRequestId !== null && (typeof suppliedRequestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(suppliedRequestId))) {
      return c.json({ error: "Invalid upload request ID" }, 400);
    }
    const requestId = suppliedRequestId || crypto.randomUUID();
    if (file.size > MAX_DOCUMENT_UPLOAD_BYTES) {
      return c.json({ error: `File exceeds ${Math.floor(MAX_DOCUMENT_UPLOAD_BYTES / 1024 / 1024)}MB upload limit` }, 413);
    }
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    const detectedMimeType = detectMimeType(bytes, file.type);
    if (!detectedMimeType || !ALLOWED_DOCUMENT_MIME_TYPES.includes(detectedMimeType)) {
      return c.json({ error: "Unsupported file type. Upload PDF, DOCX, PNG, JPG, or JPEG." }, 415);
    }

    const safeFileName = sanitizeFilename(file.name);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", buffer)),
      b => b.toString(16).padStart(2, "0")).join("");
    const fingerprint = JSON.stringify([documentType, safeFileName, detectedMimeType, digest]);
    // Persist the object identity before any put. If a write or commit fails,
    // the same intent can resume at the same key; never delete an uncertain put.
    const reserved = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const [owned] = await tx`SELECT id FROM loans WHERE id = ${loanId} AND company_id = ${user.companyId} FOR UPDATE`;
      if (!owned) return null;
      const [prior] = await tx`SELECT * FROM loan_document_uploads WHERE loan_id = ${loanId}
        AND actor_id = ${user.userId} AND request_id = ${requestId}`;
      if (prior) return prior;
      const key = buildDocumentKey({
        companyId: user.companyId, loanId, documentType, filename: safeFileName, mimeType: detectedMimeType,
      });
      const [created] = await tx`INSERT INTO loan_document_uploads (loan_id, actor_id, request_id, fingerprint, storage_key)
        VALUES (${loanId}, ${user.userId}, ${requestId}, ${fingerprint}, ${key}) RETURNING *`;
      return created;
    });
    if (!reserved) return c.json({ error: "Loan not found" }, 404);
    if (reserved.fingerprint !== fingerprint) return c.json({ error: "Upload request already belongs to a different file or document type" }, 409);

    const committed = await sql.begin(async (transaction) => {
      const tx = transaction as unknown as typeof sql;
      const [owned] = await tx`SELECT id FROM loans WHERE id = ${loanId} AND company_id = ${user.companyId} FOR UPDATE`;
      if (!owned) return { kind: "not-found" as const };
      const [receipt] = await tx`SELECT * FROM loan_document_uploads WHERE id = ${reserved.id}
        AND loan_id = ${loanId} AND actor_id = ${user.userId} FOR UPDATE`;
      if (!receipt) throw new Error("Missing upload receipt");
      if (receipt.completed_at) {
        const [document] = await tx`SELECT * FROM loan_documents WHERE id = ${receipt.id} AND loan_id = ${loanId}`;
        // Do not resurrect a completed document that was subsequently removed.
        return document ? { kind: "replayed" as const, document, replacedDocumentId: receipt.replaced_document_id }
          : { kind: "removed" as const };
      }
      const [existing] = await tx`SELECT id FROM loan_documents WHERE loan_id = ${loanId}
        AND document_type = ${documentType} ORDER BY uploaded_at DESC NULLS LAST, id DESC LIMIT 1`;
      await c.env.DOCUMENTS.put(receipt.storage_key, bytes, { httpMetadata: { contentType: detectedMimeType } });
      const [document] = await tx`INSERT INTO loan_documents (id, loan_id, document_type, file_name, file_path, file_size, mime_type, status, uploaded_by, uploaded_at)
        VALUES (${receipt.id}, ${loanId}, ${documentType}, ${safeFileName}, ${receipt.storage_key}, ${file.size}, ${detectedMimeType}, 'uploaded', ${user.userId}, clock_timestamp()) RETURNING *`;
      const replacedDocumentId = existing?.id || null;
      const type: "document.replaced" | "document.uploaded" = existing ? "document.replaced" : "document.uploaded";
      const action = existing ? "replace_document" : "upload_document";
      const details = { documentType, documentId: document.id, replacedDocumentId, fileName: safeFileName,
        fileSize: file.size, mimeType: detectedMimeType };
      // Commit authoritative compliance state and audit history together.
      // The optional legacy queue notification is not the durable write.
      await syncDocumentChecks(tx, loanId);
      const score = await calculateAndStoreScore(tx, loanId);
      await tx`INSERT INTO loan_timeline (id, loan_id, event_type, description, metadata, performed_by, occurred_at)
        VALUES (${document.id}, ${loanId}, ${type}, ${action}, ${tx.json({ ...details, ipAddress: auditBase(c, user, loanId).ipAddress })}, ${user.userId}, clock_timestamp())`;
      await tx`UPDATE loan_document_uploads SET completed_at = clock_timestamp(), replaced_document_id = ${replacedDocumentId} WHERE id = ${receipt.id}`;
      return { kind: "saved" as const, document, replacedDocumentId, score, type, action, details };
    });
    if (committed.kind === "not-found") return c.json({ error: "Loan not found" }, 404);
    if (committed.kind === "removed") return c.json({ error: "This upload was already completed and later removed. Start a new upload if intended." }, 409);

    // Cache failures are not failed writes. Retrying the same intent never
    // writes a second document, nor sends another logical audit event.
    if (committed.kind === "saved") {
      const effects = await Promise.allSettled([
        publishScoreCache(c.env, loanId, committed.score),
        c.env.RULE_CACHE.delete(`checklist:${loanId}`),
        c.env.COMPLIANCE_QUEUE.send({ type: committed.type, loanId, companyId: user.companyId,
          payload: committed.details, timestamp: new Date().toISOString() }),
        c.env.AUDIT_QUEUE.send({ type: committed.type, ...auditBase(c, user, loanId), action: committed.action,
          details: committed.details, outboxId: committed.document.id }),
      ]);
      if (effects.some(result => result.status === "rejected")) console.error("Document saved; post-commit notification or cache refresh incomplete", committed.document.id);
    } else {
      await Promise.allSettled([c.env.RULE_CACHE.delete(`checklist:${loanId}`), c.env.RULE_CACHE.delete(`score:${loanId}`)]);
    }
    return c.json({ document: committed.document, replacedDocumentId: committed.replacedDocumentId },
      committed.kind === "replayed" || committed.replacedDocumentId ? 200 : 201);
  } finally {
    await sql.end();
  }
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
