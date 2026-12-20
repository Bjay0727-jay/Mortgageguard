import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { LoanAuditPanel, type ReviewSource } from "./loan-audit-panel";
import type { ChecklistRow } from "@/lib/loan-workspace";

function row(overrides: Partial<ChecklistRow> = {}): ChecklistRow {
  return { documentType: "disclosure", displayName: "Fictional disclosure", isMandatory: true, source: "company", pipelineStage: "processing", uploaded: true, status: null, uploadStatus: "delivered", ...overrides };
}
const actions = () => ({
  onChecklist: vi.fn(), onTimeline: vi.fn(), onRetryChecklist: vi.fn(), onRetryTimeline: vi.fn(),
});

describe("loan audit review", () => {
  it("counts invalid and missing required documents, not optional or not-applicable items", async () => {
    const user = userEvent.setup();
    const handlers = actions();
    render(<LoanAuditPanel loanId="synthetic/1 & 2" canOpenPacket {...handlers}
      checklist={{ status: "ready", data: [row(), row({ uploadStatus: "expired" }), row({ uploaded: false, uploadStatus: null }), row({ isMandatory: false, uploadStatus: "rejected" }), row({ status: "na", uploaded: false })] }}
      timeline={{ status: "ready", data: { count: 1 } }} />);
    expect(screen.getByText("2 required items need attention")).toBeVisible();
    expect(screen.getByText("1 recorded event returned.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open loan evidence packet setup" })).toHaveAttribute("href", "/evidence-packets?type=loan&loanId=synthetic%2F1%20%26%202");
    await user.click(screen.getByRole("button", { name: "Review checklist" }));
    await user.click(screen.getByRole("button", { name: "View timeline" }));
    expect(handlers.onChecklist).toHaveBeenCalledOnce();
    expect(handlers.onTimeline).toHaveBeenCalledOnce();
  });

  it("keeps failed, loading, and empty evidence distinct and hides unauthorized packet setup", async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const unavailable: ReviewSource<ChecklistRow[]> = { status: "unavailable" };
    const { rerender } = render(<LoanAuditPanel loanId="demo-2" canOpenPacket={false} {...handlers}
      checklist={unavailable} timeline={{ status: "loading" }} />);
    expect(screen.getByText("Document status is unavailable.")).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Recorded activity" })).getByRole("status")).toHaveTextContent("Loading audit history");
    expect(screen.queryByText("No recorded events.")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry documents" }));
    expect(handlers.onRetryChecklist).toHaveBeenCalledOnce();
    rerender(<LoanAuditPanel loanId="demo-2" canOpenPacket={false} {...handlers}
      checklist={{ status: "ready", data: [] }} timeline={{ status: "ready", data: { count: 0 } }} />);
    expect(screen.getByText("No required items returned.")).toBeVisible();
    expect(screen.getByText("No recorded events.")).toBeVisible();
  });
});
