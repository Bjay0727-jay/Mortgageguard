import { describe, expect, it } from "vitest";
import { loanQueueSummary } from "./loan-queue";

describe("loan queue document guidance", () => {
  it("links to the correct loan checklist for recorded gaps", () => {
    expect(loanQueueSummary({ id: "loan-a", docs_complete: 2, docs_required: 3 })).toEqual({
      state: "missing", label: "1 recorded gap", action: "Review gaps", href: "/loans/loan-a?tab=checklist",
    });
  });
  it("describes counters without declaring the loan ready to advance", () => {
    expect(loanQueueSummary({ id: "loan-b", docs_complete: 3, docs_required: 3 })).toEqual({
      state: "recorded", label: "No gaps recorded", action: "Review loan", href: "/loans/loan-b",
    });
  });
  it.each([[0, 0], [null, 2], [2, null], [-1, 2], [3, 2], [0.5, 2]])(
    "routes unconfirmed counters (%s, %s) to the checklist", (complete, required) => {
      expect(loanQueueSummary({ id: "loan-c", docs_complete: complete, docs_required: required })).toEqual({
        state: "unknown", label: "Not confirmed", action: "Check documents", href: "/loans/loan-c?tab=checklist",
      });
    },
  );
});
