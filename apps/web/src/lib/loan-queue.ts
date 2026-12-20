type QueueLoan = {
  id: string;
  docs_complete?: number | null;
  docs_required?: number | null;
};

// The list API returns stored counters, not the current checklist or stage gate.
// Zero requirements, missing counters, and inconsistent counts are unconfirmed.
export function loanQueueSummary({ id, docs_complete: complete, docs_required: required }: QueueLoan) {
  const loanPath = `/loans/${encodeURIComponent(id)}`;
  const checklist = `${loanPath}?tab=checklist`;
  if (typeof complete !== "number" || typeof required !== "number" ||
    !Number.isSafeInteger(complete) || !Number.isSafeInteger(required) ||
    complete < 0 || required <= 0 || complete > required) {
    return { state: "unknown", label: "Not confirmed", action: "Check documents", href: checklist } as const;
  }
  const gaps = required - complete;
  if (gaps > 0) {
    return { state: "missing", label: `${gaps} recorded gap${gaps === 1 ? "" : "s"}`, action: "Review gaps", href: checklist } as const;
  }
  return { state: "recorded", label: "No gaps recorded", action: "Review loan", href: loanPath } as const;
}
