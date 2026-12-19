"use client";

import Link from "next/link";
import { Button, Card } from "@/components/ui";
import { checklistRowState, type ChecklistRow } from "@/lib/loan-workspace";

export type ReviewSource<T> =
  | { status: "loading" | "unavailable" }
  | { status: "ready"; data: T };

export function LoanAuditPanel({
  loanId,
  checklist,
  timeline,
  canOpenPacket,
  onChecklist,
  onTimeline,
  onRetryChecklist,
  onRetryTimeline,
}: {
  loanId: string;
  checklist: ReviewSource<ChecklistRow[]>;
  timeline: ReviewSource<{ count: number }>;
  canOpenPacket: boolean;
  onChecklist: () => void;
  onTimeline: () => void;
  onRetryChecklist: () => void;
  onRetryTimeline: () => void;
}) {
  const required = checklist.status === "ready" ? checklist.data.filter((item) => item.isMandatory) : [];
  const remaining = required.filter((item) => ["invalid", "missing"].includes(checklistRowState(item))).length;
  return (
    <Card className="space-y-4" aria-label="Audit review">
      <div>
        <h2 className="font-semibold text-[var(--gray-900)]">Audit review</h2>
        <p className="mt-1 text-sm text-[var(--gray-600)]">
          Review the recorded documents and activity for this loan. This summary is not a stage-gate or exam-readiness decision.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <section className="min-w-0 rounded-lg border border-[var(--gray-200)] p-3" aria-label="Required documents">
          <h3 className="text-sm font-semibold">Required documents</h3>
          {checklist.status === "loading" && <p role="status" className="mt-1 text-sm">Loading required documents…</p>}
          {checklist.status === "unavailable" && (
            <>
              <p className="mt-1 text-sm">Document status is unavailable.</p>
              <Button variant="secondary" size="sm" className="mt-2" onClick={onRetryChecklist}>Retry documents</Button>
            </>
          )}
          {checklist.status === "ready" && (
            <>
              <p className="mt-1 text-sm">
                {!required.length ? "No required items returned." : remaining > 0
                  ? `${remaining} required ${remaining === 1 ? "item needs" : "items need"} attention`
                  : "No missing or invalid required items."}
              </p>
              <Button variant="secondary" size="sm" className="mt-2" onClick={onChecklist}>Review checklist</Button>
            </>
          )}
        </section>
        <section className="min-w-0 rounded-lg border border-[var(--gray-200)] p-3" aria-label="Recorded activity">
          <h3 className="text-sm font-semibold">Recorded activity</h3>
          {timeline.status === "loading" && <p role="status" className="mt-1 text-sm">Loading audit history…</p>}
          {timeline.status === "unavailable" && (
            <>
              <p className="mt-1 text-sm">Audit history is unavailable.</p>
              <Button variant="secondary" size="sm" className="mt-2" onClick={onRetryTimeline}>Retry audit history</Button>
            </>
          )}
          {timeline.status === "ready" && (
            <>
              <p className="mt-1 text-sm">{timeline.data.count === 0 ? "No recorded events." : `${timeline.data.count} recorded ${timeline.data.count === 1 ? "event" : "events"} returned.`}</p>
              <Button variant="secondary" size="sm" className="mt-2" onClick={onTimeline}>View timeline</Button>
            </>
          )}
        </section>
      </div>
      {canOpenPacket && (
        <Link className="inline-block rounded px-1 py-2 text-sm font-semibold text-[var(--royal)] underline underline-offset-4 focus-visible:outline-2" href={`/evidence-packets?type=loan&loanId=${encodeURIComponent(loanId)}`}>
          Open loan evidence packet setup
        </Link>
      )}
    </Card>
  );
}
