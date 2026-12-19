import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import LoanDetailPage from "./page";

const mocked = vi.hoisted(() => ({ id: "loan-a", get: vi.fn(), toast: vi.fn(), params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: mocked.id }), useSearchParams: () => mocked.params }));
vi.mock("@/lib/api", () => ({ api: { get: mocked.get } }));
vi.mock("@/lib/capabilities", () => ({ useCapabilities: () => ({ can: (cap: string) => cap === "generateEvidencePackets" }) }));
vi.mock("@/components/ui", async (load) => ({ ...await load<object>(), useToast: () => ({ toast: mocked.toast }) }));

const loan = (id: string) => ({
  id, loan_number: id.toUpperCase(), borrower_first_name: "Demo", borrower_last_name: id,
  property_address: "100 Demo Way", property_city: "Demo", property_state: "TX", property_zip: "00000",
  status: "processing", loan_purpose: "purchase", loan_product: "conventional", loan_type: "conventional",
  loan_amount: "200000", interest_rate: "6", loan_term: 360, lien_position: "first", occupancy_type: "primary",
  compliance_score: 25, docs_complete: 0, docs_required: 1, originator_name: "Demo officer",
  application_date: "2026-12-01", closing_date: null,
});

describe("Loan Detail audit entry point", () => {
  it("retains the loan, retries the independent timeline, and resets when navigating to another record", async () => {
    mocked.id = "loan-a";
    let timelineAttempts = 0;
    mocked.get.mockImplementation(async (path: string) => {
      const id = path.includes("loan-a") ? "loan-a" : "loan-b";
      if (path.endsWith("/timeline")) {
        if (id === "loan-a" && timelineAttempts++ === 0) throw Error("test offline");
        return { events: id === "loan-a" ? [{ id: "event-a" }] : [] };
      }
      if (path.endsWith("/checklist")) return { checklist: [] };
      if (path.endsWith("/integrity")) return { integrity: null };
      if (path.endsWith("/tasks")) return { tasks: [] };
      if (path.endsWith("/notes")) return { notes: [] };
      return { loan: loan(id) };
    });
    const user = userEvent.setup();
    const { rerender } = render(<LoanDetailPage />);
    expect(await screen.findByRole("heading", { name: "LOAN-A" })).toBeVisible();
    expect(await screen.findByText("Audit history is unavailable.")).toBeVisible();
    expect(screen.getByText("No required items returned.")).toBeVisible();
    expect(screen.queryByRole("link", { name: "Open loan evidence packet setup" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry audit history" }));
    expect(await screen.findByText("1 recorded event returned.")).toBeVisible();
    mocked.id = "loan-b";
    rerender(<LoanDetailPage />);
    expect(await screen.findByRole("heading", { name: "LOAN-B" })).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Recorded activity" })).getByText("No recorded events.")).toBeVisible();
    expect(screen.queryByText("1 recorded event returned.")).not.toBeInTheDocument();
  });
});
