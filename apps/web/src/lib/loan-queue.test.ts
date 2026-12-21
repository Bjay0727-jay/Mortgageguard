import { describe, expect, it } from "vitest";
import { loanQueuePage, loanQueueSummary } from "./loan-queue";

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

describe("loan queue pages", () => {
  it("makes the 51st loan reachable without searching", () => {
    expect(loanQueuePage({ limit: 50, offset: 0, total: 51 }, 50)).toEqual({
      first: 1, last: 50, total: 51, previousOffset: null, nextOffset: 50,
    });
    expect(loanQueuePage({ limit: 50, offset: 50, total: 51 }, 1)).toEqual({
      first: 51, last: 51, total: 51, previousOffset: 0, nextOffset: null,
    });
  });
  it("does not offer a next page for an empty or exactly full result", () => {
    expect(loanQueuePage({ limit: 50, offset: 0, total: 0 }, 0).nextOffset).toBeNull();
    expect(loanQueuePage({ limit: 50, offset: 0, total: 50 }, 50).nextOffset).toBeNull();
  });
});
