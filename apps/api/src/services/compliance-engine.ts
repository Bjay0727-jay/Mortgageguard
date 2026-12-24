// ─────────────────────────────────────────────────────
// MortgageGuard — Compliance Engine Service
// The core of the platform: rule resolution, checklist
// generation, gate evaluation, and score calculation.
// ─────────────────────────────────────────────────────
import postgres from "postgres";
import type { Env, ComplianceEvent } from "../env";
import { deriveConditionalDocuments } from "../lib/loan-conditional-docs";

// ─── Types ───
interface ResolvedRule {
  ruleId: string;
  stateCode: string;
  ruleName: string;
  ruleCategory: string;
}

interface ChecklistItem {
  requiredDocumentId: string;
  stateRuleId: string;
  documentType: string;
  displayName: string;
  isMandatory: boolean;
  weight: number;
  pipelineStage: string | null;
  source: "federal" | "state";
  stateCode: string;
}

interface GateResult {
  canAdvance: boolean;
  satisfiedCount: number;
  requiredCount: number;
  unsatisfied: { requiredDocumentId: string; documentType: string; displayName: string }[];
  warnings: string[];
}

interface ComplianceScore {
  score: number;
  totalWeight: number;
  satisfiedWeight: number;
  breakdown: {
    mandatory: { total: number; satisfied: number };
    stateSpecific: { total: number; satisfied: number };
    recommended: { total: number; satisfied: number };
  };
}

// ─── Cache Key Builders ───
const cacheKey = {
  stateRules: (state: string) => `rules:${state}`,
  checklist: (loanId: string) => `checklist:${loanId}`,
  score: (loanId: string) => `score:${loanId}`,
};

const CACHE_TTL_SECONDS = 900; // 15 minutes

// ─── State Rule Resolver ───
// Step 1: Given a state code, return all active rules for that state
export async function resolveStateRules(
  stateCode: string,
  env: Env
): Promise<ResolvedRule[]> {
  // Check KV cache first
  const cached = await env.RULE_CACHE.get(cacheKey.stateRules(stateCode), "json");
  if (cached) return cached as ResolvedRule[];

  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

  const rules = await sql`
    SELECT id as "ruleId", state_code as "stateCode", rule_name as "ruleName", rule_category as "ruleCategory"
    FROM state_rules
    WHERE state_code = ${stateCode}
      AND is_active = true
      AND effective_date <= CURRENT_DATE
    ORDER BY rule_category, rule_name
  `;

  // Cache for 15 minutes
  await env.RULE_CACHE.put(
    cacheKey.stateRules(stateCode),
    JSON.stringify(rules),
    { expirationTtl: CACHE_TTL_SECONDS }
  );

  return rules as unknown as ResolvedRule[];
}

// ─── Checklist Generator ───
// Step 2: Merge federal + state rules, filter by loan attributes, produce unified checklist
export async function generateChecklist(
  loanId: string,
  propertyState: string,
  loanType: string,
  loanPurpose: string,
  loanProduct: string,
  env: Env
): Promise<ChecklistItem[]> {
  // Check cache
  const cached = await env.RULE_CACHE.get(cacheKey.checklist(loanId), "json");
  if (cached) return cached as ChecklistItem[];

  const checklist = await resolveChecklist(propertyState, loanType, loanPurpose, loanProduct, env);

  // Cache the resolved checklist
  await env.RULE_CACHE.put(
    cacheKey.checklist(loanId),
    JSON.stringify(checklist),
    { expirationTtl: CACHE_TTL_SECONDS }
  );

  return checklist;
}

// Uncached rule resolution. Persisted compliance checks are built from this, so
// a checklist cached before a correction or a rules load can't be written back.
async function resolveChecklist(
  propertyState: string,
  loanType: string,
  loanPurpose: string,
  loanProduct: string,
  env: Env
): Promise<ChecklistItem[]> {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

  // Single query: join state_rules + required_documents, filtered by loan attributes
  // Fetches BOTH federal (state_code = 'FED') and state-specific rules
  const items = await sql`
    SELECT
      rd.id as "requiredDocumentId",
      sr.id as "stateRuleId",
      rd.document_type as "documentType",
      rd.display_name as "displayName",
      rd.is_mandatory as "isMandatory",
      rd.weight,
      rd.pipeline_stage as "pipelineStage",
      sr.state_code as "stateCode",
      CASE WHEN sr.state_code = 'FED' THEN 'federal' ELSE 'state' END as "source"
    FROM required_documents rd
    JOIN state_rules sr ON sr.id = rd.state_rule_id
    WHERE sr.is_active = true
      AND sr.effective_date <= CURRENT_DATE
      AND sr.state_code IN (${propertyState}, 'FED')
      AND (rd.loan_type_filter IS NULL OR rd.loan_type_filter = ${loanType})
      AND (rd.loan_purpose_filter IS NULL OR rd.loan_purpose_filter = ${loanPurpose})
      AND (rd.loan_product_filter IS NULL OR rd.loan_product_filter = ${loanProduct})
    ORDER BY rd.weight DESC, rd.display_name
  `;

  // Deduplicate by document_type (federal and state may both require same doc)
  const seen = new Set<string>();
  const checklist: ChecklistItem[] = [];
  for (const item of items) {
    if (!seen.has(item.documentType)) {
      seen.add(item.documentType);
      checklist.push(item as ChecklistItem);
    }
  }

  return checklist;
}

// ─── Gate Document Status Policy ───
// Only "current/valid" document statuses satisfy a gate. A document that is
// rejected, expired, or deleted (row removed) must NOT count. These are the
// statuses that exist in the doc_status enum AND represent a usable document;
// `pending` (not yet processed) and `rejected`/`expired` are intentionally
// excluded. ("verified"/"superseded" are not in the schema, so they're omitted.)
export const GATE_SATISFYING_DOCUMENT_STATUSES = ["uploaded", "signed", "delivered"] as const;

export function isGateSatisfyingStatus(status: string | null | undefined): boolean {
  return !!status && (GATE_SATISFYING_DOCUMENT_STATUSES as readonly string[]).includes(status);
}

interface GateRequirementRow {
  requiredDocumentId: string;
  documentType: string;
  displayName: string;
}
interface LoanDocumentRow {
  documentType: string;
  status: string | null;
  uploadedAt: string | Date;
}

// Pure gate-satisfaction logic (no DB) so the edge cases are unit-testable.
//
// Replacement semantics (Option B): previous loan_documents rows are NOT mutated
// on replace, so gate evaluation considers ONLY the LATEST document per
// document_type (by uploaded_at) and counts it only if its status is valid.
// Consequently a stale/superseded older row never satisfies a gate, and a newer
// replacement with a valid status does.
export function computeGateSatisfaction(params: {
  requirements: GateRequirementRow[];
  documents: LoanDocumentRow[];
  waivedRequiredDocumentIds?: Iterable<string>;
}): { unsatisfied: GateRequirementRow[]; satisfiedCount: number } {
  const latestByType = new Map<string, LoanDocumentRow>();
  for (const doc of params.documents) {
    const prev = latestByType.get(doc.documentType);
    if (!prev || new Date(doc.uploadedAt).getTime() >= new Date(prev.uploadedAt).getTime()) {
      latestByType.set(doc.documentType, doc);
    }
  }

  const waived = new Set(params.waivedRequiredDocumentIds ?? []);
  const unsatisfied = params.requirements.filter((req) => {
    if (waived.has(req.requiredDocumentId)) return false; // explicitly waived / N/A
    const latest = latestByType.get(req.documentType);
    return !(latest && isGateSatisfyingStatus(latest.status));
  });

  return { unsatisfied, satisfiedCount: params.requirements.length - unsatisfied.length };
}

// ─── Gate Evaluator ───
// Step 3: Check if a loan can advance to the target stage
export async function evaluateGate(
  loanId: string,
  targetStage: string,
  env: Env
): Promise<GateResult> {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

  const [loan] = await sql`SELECT property_state, loan_purpose, loan_product, loan_type, lien_position, texas_cashout_type, company_id FROM loans WHERE id = ${loanId}`;

  // Checks are normally created by the loan.created queue job. If it hasn't run
  // (delayed, lost, or it ran before rules were loaded) create them now, so a
  // loan can't pass the gate just because its requirements aren't recorded yet.
  if (loan) {
    const [existingCheck] = await sql`SELECT id FROM compliance_checks WHERE loan_id = ${loanId} LIMIT 1`;
    if (!existingCheck) await initializeComplianceChecks(loanId, loan.company_id, env);
  }

  // Mandatory required documents gating this stage.
  const gateRequirements = await sql`
    SELECT
      rd.id as "requiredDocumentId",
      rd.document_type as "documentType",
      rd.display_name as "displayName"
    FROM compliance_checks cc
    JOIN required_documents rd ON rd.id = cc.required_document_id
    WHERE cc.loan_id = ${loanId}
      AND rd.pipeline_stage = ${targetStage}
      AND rd.is_mandatory = true
  `;

  // Checks an officer explicitly waived or marked not-applicable count as satisfied
  // without a document. ('pass' is intentionally NOT trusted here — document
  // presence/status is the authoritative signal so a later rejection/deletion
  // correctly un-satisfies the gate.)
  const waived = await sql`
    SELECT required_document_id FROM compliance_checks
    WHERE loan_id = ${loanId} AND result IN ('waived', 'na')
  `;

  // All documents for the loan; computeGateSatisfaction picks the latest valid one
  // per type. Cast status to text so this works whether the column is an enum or
  // varchar in the deployed database.
  const documents = await sql`
    SELECT document_type as "documentType", status::text as "status", uploaded_at as "uploadedAt"
    FROM loan_documents
    WHERE loan_id = ${loanId}
  `;

  // Conditional mandatory documents (TX cash-out / reverse / wrap / ARM / company
  // disclosure) have no required_documents row, so they must be gated here too —
  // otherwise a loan could advance without uploading a newly-required document.
  let conditionalReqs: GateRequirementRow[] = [];
  if (loan) {
    const [company] = await sql`SELECT entity_type FROM companies WHERE id = ${loan.company_id}`;
    const present = new Set((gateRequirements as unknown as GateRequirementRow[]).map((r) => r.documentType));
    conditionalReqs = deriveConditionalDocuments({
      propertyState: loan.property_state,
      loanPurpose: loan.loan_purpose,
      loanProduct: loan.loan_product,
      loanType: loan.loan_type,
      lienPosition: loan.lien_position,
      texasCashoutType: loan.texas_cashout_type,
      companyEntityType: company?.entity_type,
    })
      .filter((d) => d.pipelineStage === targetStage && !present.has(d.documentType))
      .map((d) => ({ requiredDocumentId: `cond:${d.documentType}`, documentType: d.documentType, displayName: d.displayName }));
  }

  const requirements = [...(gateRequirements as unknown as GateRequirementRow[]), ...conditionalReqs];

  const { unsatisfied, satisfiedCount } = computeGateSatisfaction({
    requirements,
    documents: documents as unknown as LoanDocumentRow[],
    waivedRequiredDocumentIds: waived.map((w) => w.required_document_id),
  });

  return {
    canAdvance: unsatisfied.length === 0,
    satisfiedCount,
    requiredCount: requirements.length,
    unsatisfied: unsatisfied.map((u) => ({
      requiredDocumentId: u.requiredDocumentId,
      documentType: u.documentType,
      displayName: u.displayName,
    })),
    // No-requirements-configured is NON-BLOCKING (MVP): empty/demo environments
    // shouldn't hard-fail just because rules aren't loaded. The dashboard already
    // warns when Texas rules are missing. See buildStageReadiness for how this
    // becomes a warning (not a blocker).
    warnings: requirements.length === 0 ? ["No mandatory document requirements are configured for this stage."] : [],
  };
}

// ─── Score Calculator ───
// Step 4: Compute weighted compliance score
export async function calculateScore(
  loanId: string,
  env: Env
): Promise<ComplianceScore> {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

  const result = await calculateAndStoreScore(sql, loanId);
  await publishScoreCache(env, loanId, result);
  return result;
}

// Allow document metadata, checks and the persisted score to commit together.
// No KV side effects here: callers may still be inside a database transaction.
export async function calculateAndStoreScore(
  sql: ReturnType<typeof postgres>,
  loanId: string,
): Promise<ComplianceScore> {
  const results = await sql`
    SELECT
      cc.result,
      rd.weight,
      rd.is_mandatory as "isMandatory",
      CASE WHEN sr.state_code != 'FED' THEN true ELSE false END as "isStateSpecific"
    FROM compliance_checks cc
    JOIN required_documents rd ON rd.id = cc.required_document_id
    JOIN state_rules sr ON sr.id = cc.state_rule_id
    WHERE cc.loan_id = ${loanId}
  `;

  let totalWeight = 0;
  let satisfiedWeight = 0;
  const breakdown = {
    mandatory: { total: 0, satisfied: 0 },
    stateSpecific: { total: 0, satisfied: 0 },
    recommended: { total: 0, satisfied: 0 },
  };

  for (const check of results) {
    const w = Number(check.weight);
    totalWeight += w;

    const isSatisfied = check.result === "pass" || check.result === "na" || check.result === "waived";
    if (isSatisfied) satisfiedWeight += w;

    if (check.isMandatory) {
      breakdown.mandatory.total++;
      if (isSatisfied) breakdown.mandatory.satisfied++;
    } else if (check.isStateSpecific) {
      breakdown.stateSpecific.total++;
      if (isSatisfied) breakdown.stateSpecific.satisfied++;
    } else {
      breakdown.recommended.total++;
      if (isSatisfied) breakdown.recommended.satisfied++;
    }
  }

  const score = totalWeight > 0 ? Math.round((satisfiedWeight / totalWeight) * 100) : 0;

  // Update the loan record with current score
  await sql`
    UPDATE loans SET
      compliance_score = ${score},
      docs_complete = ${breakdown.mandatory.satisfied + breakdown.stateSpecific.satisfied + breakdown.recommended.satisfied},
      updated_at = NOW()
    WHERE id = ${loanId}
  `;

  return { score, totalWeight, satisfiedWeight, breakdown };
}

export async function publishScoreCache(env: Env, loanId: string, result: ComplianceScore): Promise<void> {
  await env.RULE_CACHE.put(cacheKey.score(loanId), JSON.stringify(result), { expirationTtl: 300 });
}

// ─── Initialize Compliance Checks ───
// Creates any missing pending checks for the loan's CURRENT attributes. They are
// read under the row lock rather than taken from the queue message, so a delayed
// job can't restore requirements from before the loan was corrected.
export async function initializeComplianceChecks(
  loanId: string,
  companyId: string,
  env: Env
): Promise<number> {
  const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });
  try {
    const result = await sql.begin(async (transaction) => {
      // postgres.js transactions are callable tags at runtime.
      const tx = transaction as unknown as typeof sql;
      // Serialize initialization for this loan, including concurrent redeliveries.
      const [loan] = await tx`SELECT property_state, loan_type, loan_purpose, loan_product FROM loans
        WHERE id = ${loanId} AND company_id = ${companyId} FOR UPDATE`;
      if (!loan) throw new Error("Checklist creation event has no matching loan");
      const checklist = await resolveChecklist(loan.property_state, loan.loan_type, loan.loan_purpose, loan.loan_product, env);

      const addedIds: string[] = [];
      for (const item of checklist) {
        const added = await tx`
          INSERT INTO compliance_checks (loan_id, state_rule_id, required_document_id, check_type, result)
          SELECT ${loanId}, ${item.stateRuleId}, ${item.requiredDocumentId}, 'document_present', 'pending'
          WHERE NOT EXISTS (
            SELECT 1 FROM compliance_checks
            WHERE loan_id = ${loanId} AND required_document_id = ${item.requiredDocumentId}
              AND check_type = 'document_present'
          ) RETURNING id
        `;
        addedIds.push(...added.map(row => row.id as string));
      }

      await tx`UPDATE loans SET docs_required = ${checklist.length}, updated_at = NOW()
        WHERE id = ${loanId} AND docs_required IS DISTINCT FROM ${checklist.length}`;
      // Do not reset existing reviewed checks on a replay. A document may
      // already exist when the new checklist rows are first initialized.
      if (addedIds.length === 0) return { count: checklist.length, score: null };
      await syncDocumentChecks(tx, loanId, addedIds);
      const score = await calculateAndStoreScore(tx, loanId);
      return { count: checklist.length, score };
    });
    if (result.score) await Promise.allSettled([publishScoreCache(env, loanId, result.score), env.RULE_CACHE.delete(cacheKey.checklist(loanId))]);
    return result.count;
  } finally {
    await sql.end();
  }
}

// ─── Match Checks to Documents ───
// Passes or reopens each check using the gate's rule: the latest document of the
// type must have a valid status. Waived and N/A checks are left alone.
// Literal results, not a computed value, so this works for enum and varchar columns.
export async function syncDocumentChecks(sql: ReturnType<typeof postgres>, loanId: string, checkIds?: string[]): Promise<void> {
  const documents = await sql`
    SELECT document_type as "documentType", status::text as "status", uploaded_at as "uploadedAt"
    FROM loan_documents WHERE loan_id = ${loanId}`;
  const checks = await sql`
    SELECT cc.id, cc.result::text as "result", cc.required_document_id as "requiredDocumentId",
      rd.document_type as "documentType", rd.display_name as "displayName"
    FROM compliance_checks cc JOIN required_documents rd ON rd.id = cc.required_document_id
    WHERE cc.loan_id = ${loanId} AND cc.result::text IN ('pass', 'pending')
      AND (${checkIds === undefined} OR cc.id = ANY(string_to_array(${(checkIds ?? []).join(",")}, ',')::uuid[]))`;
  const { unsatisfied } = computeGateSatisfaction({
    requirements: checks as unknown as GateRequirementRow[],
    documents: documents as unknown as LoanDocumentRow[],
  });
  const missing = new Set(unsatisfied.map((row) => row.requiredDocumentId));
  for (const check of checks) {
    const satisfied = !missing.has(check.requiredDocumentId);
    if (satisfied && check.result === "pending") {
      await sql`UPDATE compliance_checks SET result = 'pass', checked_at = NOW() WHERE id = ${check.id}`;
    } else if (!satisfied && check.result === "pass") {
      await sql`UPDATE compliance_checks SET result = 'pending', checked_at = NOW() WHERE id = ${check.id}`;
    }
  }
}

// ─── Queue Consumer: Process Compliance Events ───
export async function processComplianceEvent(event: ComplianceEvent, env: Env): Promise<void> {
  switch (event.type) {
    case "loan.created": {
      await initializeComplianceChecks(event.loanId, event.companyId, env);
      break;
    }
    case "document.uploaded":
    case "document.replaced": {
      const sql = postgres(env.HYPERDRIVE.connectionString, { max: 5, fetch_types: false });

      try {
        const score = await sql.begin(async (transaction) => {
          const tx = transaction as unknown as typeof sql;
          const [loan] = await tx`SELECT id FROM loans WHERE id = ${event.loanId} AND company_id = ${event.companyId} FOR UPDATE`;
          if (!loan) throw new Error("Document event has no matching loan");
          // Re-read current documents under the same lock as upload/deletion.
          // Delayed or repeated events cannot restore a deleted document.
          await syncDocumentChecks(tx, event.loanId);
          return calculateAndStoreScore(tx, event.loanId);
        });
        await publishScoreCache(env, event.loanId, score);
        await env.RULE_CACHE.delete(cacheKey.checklist(event.loanId));
      } finally {
        await sql.end();
      }
      break;
    }
    case "score.recalculate": {
      await calculateScore(event.loanId, env);
      break;
    }
    case "integration.webhook": {
      // LOS webhook: log the event and recalculate if we have a valid loanId
      const { systemId } = event.payload as { systemId: string };
      console.log(`[INTEGRATION] Webhook from ${systemId} for loan ${event.loanId}`);
      if (event.loanId && event.loanId !== "unknown") {
        await calculateScore(event.loanId, env);
      }
      break;
    }
  }
}
