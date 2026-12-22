// ─────────────────────────────────────────────────────
// MortgageGuard — Audit Trail Service
// Immutable, append-only event logging for examiner review
// ─────────────────────────────────────────────────────
import postgres from "postgres";
import type { Env, AuditEvent } from "../env";

export async function processAuditEvent(event: AuditEvent, env: Env): Promise<void> {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

  try {
    if (event.entityType === "loan") {
      const values = JSON.stringify({ ...event.details, ipAddress: event.ipAddress });
      if (event.type === "loan.created") {
        const recorded = await sql.begin(async (transaction) => {
          // postgres.js transactions are callable tags at runtime.
          const tx = transaction as unknown as (parts: TemplateStringsArray, ...params: (string | number | null)[]) => Promise<Record<string, unknown>[]>;
          // A loan is created once. Other timeline event types may legitimately repeat.
          const [loan] = await tx`SELECT id FROM loans
            WHERE id = ${event.entityId} AND company_id = ${event.companyId} FOR UPDATE`;
          if (!loan) throw new Error("Audit creation event has no matching loan");
          const [existing] = await tx`SELECT 1 FROM loan_timeline
            WHERE loan_id = ${event.entityId} AND event_type = 'loan.created' LIMIT 1`;
          if (existing) return false;
          await tx`INSERT INTO loan_timeline (loan_id, event_type, description, metadata, performed_by)
            VALUES (${event.entityId}, ${event.type}, ${event.action}, ${values}, ${event.userId})`;
          return true;
        });
        if (!recorded) return;
      } else if (event.outboxId) {
        // Outbox delivery is at-least-once: reuse the outbox id as the row id.
        await sql`INSERT INTO loan_timeline (id, loan_id, event_type, description, metadata, performed_by)
          VALUES (${event.outboxId}, ${event.entityId}, ${event.type}, ${event.action}, ${values}, ${event.userId})
          ON CONFLICT (id) DO NOTHING`;
      } else {
        await sql`INSERT INTO loan_timeline (loan_id, event_type, description, metadata, performed_by)
          VALUES (${event.entityId}, ${event.type}, ${event.action}, ${values}, ${event.userId})`;
      }
    }
  } finally {
    await sql.end();
  }

  // Always log to a general audit table (future: Elasticsearch)
  // For now, we append to a lightweight audit log
  console.log(`[AUDIT] ${event.timestamp} | ${event.type} | ${event.entityType}:${event.entityId} | user:${event.userId} | ${event.action}`);
}
