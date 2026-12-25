import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import EvidencePacketsPage from "./page";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  toast: vi.fn(),
  query: "type=loan&loanId=old",
}));

vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(mocks.query) }));
vi.mock("@/lib/api", () => ({ api: { get: mocks.get, post: mocks.post }, saveBlob: vi.fn() }));
vi.mock("@/lib/capabilities", () => ({ useCapabilities: () => ({ can: () => true }) }));
vi.mock("@/components/ui", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui")>(),
  useToast: () => ({ toast: mocks.toast }),
}));

const oldLoan = { id: "old", loan_number: "OLD-101", borrower_first_name: "Old", borrower_last_name: "Fixture" };
const newLoan = { id: "new", loan_number: "NEW-202", borrower_first_name: "New", borrower_last_name: "Fixture" };
const generate = () => screen.getByRole("button", { name: "Generate packet" });
const loanSelector = () => screen.getByRole("combobox", { name: "Loan", exact: true });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.query = "type=loan&loanId=old";
  mocks.get.mockImplementation(async (path) => {
    if (path === "/api/v1/loans?limit=100") return { loans: [newLoan] };
    if (path === "/api/v1/loans/old") return { loan: oldLoan };
    return { packets: [] };
  });
  mocks.post.mockResolvedValue({ packet: { title: "Synthetic packet", summary: { status: "critical", blockerCount: 2, warningCount: 0 } } });
});

describe("Evidence packet loan selection", () => {
  it("resolves an older loan and sends the same ID only once it is visible", async () => {
    let resolveLoan!: (value: { loan: typeof oldLoan }) => void;
    const pending = new Promise<{ loan: typeof oldLoan }>((resolve) => { resolveLoan = resolve; });
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path) => path === "/api/v1/loans/old" ? pending : get(path));

    render(<EvidencePacketsPage />);
    await screen.findByRole("option", { name: "NEW-202 — Fixture, New" });
    expect(screen.getByText("Loading the linked loan…")).toBeInTheDocument();
    expect(loanSelector()).toHaveValue("");
    expect(generate()).toBeDisabled();
    fireEvent.click(generate());
    expect(mocks.post).not.toHaveBeenCalled();

    resolveLoan({ loan: oldLoan });
    await screen.findByRole("option", { name: "OLD-101 — Fixture, Old" });
    expect(loanSelector()).toHaveValue("old");
    fireEvent.click(generate());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/v1/evidence-packets/loan/old", expect.any(Object)));
    expect(mocks.post).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the linked loan can't load and allows an explicit selection", async () => {
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path) => path === "/api/v1/loans/old" ? Promise.reject(new Error("Not found")) : get(path));

    render(<EvidencePacketsPage />);
    await screen.findByText(/Could not load the linked loan/);
    expect(loanSelector()).toHaveValue("");
    expect(generate()).toBeDisabled();
    fireEvent.click(generate());
    expect(mocks.post).not.toHaveBeenCalled();

    fireEvent.change(loanSelector(), { target: { value: "new" } });
    expect(loanSelector()).toHaveValue("new");
    fireEvent.click(generate());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/v1/evidence-packets/loan/new", expect.any(Object)));
  });

  it("shows list errors but still resolves the exact linked loan independently", async () => {
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path) => path === "/api/v1/loans?limit=100" ? Promise.reject(new Error("Unavailable")) : get(path));

    render(<EvidencePacketsPage />);
    await screen.findByText(/Could not load the recent loan list/);
    await screen.findByRole("option", { name: "OLD-101 — Fixture, Old" });
    expect(loanSelector()).toHaveValue("old");
    expect(generate()).toBeEnabled();
  });

  it("describes the loan export as a working summary and sends the chosen sources setting", async () => {
    render(<EvidencePacketsPage />);
    await screen.findByRole("option", { name: "OLD-101 — Fixture, Old" });
    expect(screen.getByText(/Working evidence summary.*contains borrower details/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Include document inventory" })).toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "Include regulatory sources" }));
    fireEvent.click(generate());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(
      "/api/v1/evidence-packets/loan/old",
      expect.objectContaining({ includeRegulatorySources: false, includeDocuments: true }),
    ));
  });

  it("does not allow a stale linked response to change selection after navigation", async () => {
    let resolveLoan!: (value: { loan: typeof oldLoan }) => void;
    const get = mocks.get.getMockImplementation()!;
    mocks.get.mockImplementation((path) => path === "/api/v1/loans/old"
      ? new Promise((resolve) => { resolveLoan = resolve; })
      : get(path));
    const { rerender } = render(<EvidencePacketsPage />);
    await waitFor(() => expect(mocks.get).toHaveBeenCalledWith("/api/v1/loans/old"));

    mocks.query = "type=loan&loanId=new";
    rerender(<EvidencePacketsPage />);
    expect(loanSelector()).toHaveValue("new");
    await act(async () => resolveLoan({ loan: oldLoan }));
    expect(loanSelector()).toHaveValue("new");
    expect(screen.queryByRole("option", { name: "OLD-101 — Fixture, Old" })).not.toBeInTheDocument();
  });
});

it("retries an ambiguous generation with the same intent and creates a new intent only after confirmation", async () => {
  const packet = { record: { id: "packet-1", status: "generated", title: "Synthetic" }, packet: { title: "Synthetic", summary: { status: "critical", blockerCount: 2, warningCount: 0 } } };
  mocks.post.mockRejectedValueOnce(new Error("Reply lost")).mockResolvedValue(packet);
  render(<EvidencePacketsPage />);
  await screen.findByRole("option", { name: "OLD-101 — Fixture, Old" });
  fireEvent.click(generate());
  const retry = await screen.findByRole("button", { name: "Retry same packet" });
  expect(loanSelector()).toBeDisabled();
  const first = mocks.post.mock.calls[0];
  expect(first[1].requestId).toMatch(/^[0-9a-f-]{36}$/);
  fireEvent.click(retry);
  await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
  expect(mocks.post.mock.calls[1]).toEqual(first);
  await screen.findByText("Last confirmed packet");
  fireEvent.click(generate());
  await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
  expect(mocks.post.mock.calls[2][1].requestId).not.toBe(first[1].requestId);
});
