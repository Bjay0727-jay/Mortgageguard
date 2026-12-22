import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import NewLoanWizard from "./page";

const { get, post, push } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), push: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { get, post } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/lib/capabilities", () => ({ useCapabilities: () => ({ can: () => true }) }));
vi.mock("@/components/ui", async (original) => ({ ...(await original<object>()), useToast: () => ({ toast: vi.fn() }) }));

it("reuses the save id when retrying the same loan and changes it with the details", async () => {
  get.mockResolvedValue({
    licensedStates: ["TX"], companyEntityType: null, loanPurposes: ["purchase"], loanProducts: ["conventional"],
    loanTypes: ["fixed"], texasCashoutTypes: ["none"], lienPositions: ["first"], occupancyTypes: ["primary"],
    assignableUsers: [], ruleLoadStatus: { TX: true }, warnings: [],
  });
  post.mockRejectedValueOnce(new Error("Failed to fetch")).mockRejectedValueOnce(new Error("Failed to fetch"));
  post.mockResolvedValue({ loan: { id: "saved" } });
  const user = userEvent.setup();
  const next = () => user.click(screen.getByRole("button", { name: /next|continue/i }));
  const fill = async (label: RegExp, value: string) => user.type(screen.getByLabelText(label), value);
  const save = () => user.click(screen.getByRole("button", { name: /create loan|save loan/i }));

  render(<NewLoanWizard />);
  await screen.findByLabelText(/first name/i);
  await fill(/first name/i, "Example"); await fill(/last name/i, "Borrower"); await next();
  await fill(/address/i, "1 Fictional Lane"); await fill(/city/i, "Example City"); await fill(/zip/i, "00000"); await next();
  await fill(/loan number/i, "DEMO-1"); await next(); await next();

  await save(); await screen.findByRole("alert");
  await save(); await screen.findByRole("alert");
  await user.click(screen.getByRole("button", { name: /back/i }));
  await fill(/lender name/i, "Fictional Lender"); await next(); await save();

  const ids = post.mock.calls.map(([, body]) => body.requestId);
  expect(ids).toHaveLength(3);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
  expect(push).toHaveBeenCalledWith("/loans/saved");
});
