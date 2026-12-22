// ─────────────────────────────────────────────────────
// MortgageGuard — Cloudflare Worker Environment Types
// ─────────────────────────────────────────────────────

export interface Env {
  // Hyperdrive (Neon PostgreSQL)
  HYPERDRIVE: Hyperdrive;

  // R2 Object Storage
  DOCUMENTS: R2Bucket;
  EXPORTS: R2Bucket;
  // Staging only: S3-compatible storage used in place of the R2 bindings.
  STORAGE_ENDPOINT?: string;
  STORAGE_REGION?: string;
  STORAGE_ACCESS_KEY_ID?: string;
  STORAGE_SECRET_ACCESS_KEY?: string;

  // KV Namespaces
  RULE_CACHE: KVNamespace;
  SESSIONS: KVNamespace;

  // Queues
  COMPLIANCE_QUEUE: Queue<ComplianceEvent>;
  AUDIT_QUEUE: Queue<AuditEvent>;
  // Physical Cloudflare queue names, not binding labels. Both required outside legacy environments.
  COMPLIANCE_QUEUE_NAME?: string;
  AUDIT_QUEUE_NAME?: string;

  // Environment variables
  ENVIRONMENT: string;
  APP_NAME: string;
  JWT_SECRET: string;
  RESEND_API_KEY?: string;
  // Public base URL of the web app, used to build invite links (e.g.
  // https://app.mortgageguard.com). Optional — falls back to a relative path.
  APP_BASE_URL?: string;
}

// ─── Queue Event Types ───
export interface ComplianceEvent {
  type: "loan.created" | "document.uploaded" | "document.replaced" | "stage.changed" | "score.recalculate" | "integration.webhook";
  loanId: string;
  companyId: string;
  payload: Record<string, unknown>;
  timestamp: string;
}

export interface AuditEvent {
  type: string;
  entityType: "loan" | "document" | "program" | "user" | "company" | "regulatory_source";
  entityId: string;
  companyId: string;
  userId: string | null;
  action: string;
  details: Record<string, unknown>;
  ipAddress: string;
  timestamp: string;
  // Set when delivered from event_outbox; makes redelivery idempotent.
  outboxId?: string;
}
