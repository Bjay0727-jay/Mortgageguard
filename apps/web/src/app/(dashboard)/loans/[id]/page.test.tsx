import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import LoanDetailPage from "./page";

const mocked = vi.hoisted(() => ({ id: "loan-a", get: vi.fn(), upload: vi.fn(), canUpload: false, toast: vi.fn(), params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ id: mocked.id }), useSearchParams: () => mocked.params }));
vi.mock("@/lib/api", () => ({ api: { get: mocked.get, upload: mocked.upload } }));
vi.mock("@/lib/capabilities", () => ({ useCapabilities: () => ({ can: (cap: string) => cap === "generateEvidencePackets" || (mocked.canUpload && cap === "uploadLoanDocument") }) }));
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

describe("Loan document upload recovery", () => {
  it("reuses the intent after an uncertain save and retries only reads after a confirmed save", async () => {
    mocked.id = "loan-a";
    mocked.params = new URLSearchParams("tab=checklist");
    mocked.canUpload = true;
    let saved = false, readFailure = true;
    mocked.upload.mockReset();
    mocked.upload.mockRejectedValueOnce(Error("response lost")).mockImplementationOnce(async () => {
      saved = true;
      return { document: { id: "saved-doc" } };
    });
    mocked.get.mockImplementation(async (path: string) => {
      if (path.endsWith("/checklist")) {
        if (saved && readFailure) throw Error("read offline");
        return { checklist: [{ documentType: "initial_disclosure", displayName: "Initial disclosure",
          isMandatory: true, weight: 3, source: "federal", pipelineStage: "processing",
          uploaded: saved, documentId: saved ? "saved-doc" : null, fileName: saved ? "example.pdf" : null,
          status: saved ? "uploaded" : null, uploadStatus: saved ? "uploaded" : null, isSigned: false }] };
      }
      if (path.endsWith("/timeline")) return { events: [] };
      if (path.endsWith("/integrity")) return { integrity: null };
      if (path.endsWith("/tasks")) return { tasks: [] };
      if (path.endsWith("/notes")) return { notes: [] };
      return { loan: loan("loan-a") };
    });
    try {
      const user = userEvent.setup();
      render(<LoanDetailPage />);
      await user.click((await screen.findAllByRole("button", { name: "Upload", exact: true }))[0]);
      const dialog = screen.getByRole("dialog");
      await user.upload(within(dialog).getByLabelText("Select file"), new File(["%PDF-1.4"], "example.pdf", { type: "application/pdf" }));
      await user.click(within(dialog).getByRole("button", { name: "Upload document", exact: true }));
      expect(await within(dialog).findByText("response lost")).toBeVisible();
      await user.click(within(dialog).getByRole("button", { name: "Upload document", exact: true }));
      expect(await screen.findByText("Initial disclosure saved.")).toBeVisible();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(mocked.upload).toHaveBeenCalledTimes(2);
      const first = mocked.upload.mock.calls[0][1] as FormData;
      const second = mocked.upload.mock.calls[1][1] as FormData;
      expect(first.get("requestId")).toMatch(/^[0-9a-f-]{36}$/i);
      expect(second.get("requestId")).toBe(first.get("requestId"));
      readFailure = false;
      await user.click(await screen.findByRole("button", { name: "Retry refresh" }));
      expect((await screen.findAllByText("Recorded"))[0]).toBeVisible();
      expect(mocked.upload).toHaveBeenCalledTimes(2);
      expect(screen.queryByText("Initial disclosure saved.")).not.toBeInTheDocument();
    } finally {
      mocked.params = new URLSearchParams();
      mocked.canUpload = false;
    }
  });
});
