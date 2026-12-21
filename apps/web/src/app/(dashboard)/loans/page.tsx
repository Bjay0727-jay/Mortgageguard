"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { LOAN_QUEUE_PAGE_SIZE, loanQueuePage, loanQueueSummary } from "@/lib/loan-queue";
import { useCapabilities } from "@/lib/capabilities";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  PageHeader,
  ScoreBadge,
  Select,
  StatusBadge,
  Table,
  type Column,
} from "@/components/ui";

interface Loan {
  id: string;
  loan_number: string;
  borrower_first_name: string;
  borrower_last_name: string;
  property_state: string;
  property_city: string;
  status: string;
  loan_purpose: string;
  loan_product: string;
  loan_amount: string;
  compliance_score: number;
  docs_complete: number | null;
  docs_required: number | null;
  originator_name: string;
  created_at: string;
}

interface LoansResponse {
  loans: Loan[];
  pagination: { total: number; limit: number; offset: number };
}

export default function LoansPage() {
  const router = useRouter();
  const [data, setData] = useState<LoansResponse | null>(null);
  const [search, setSearch] = useState("");
  const [submittedSearch, setSubmittedSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [loadingLoans, setLoadingLoans] = useState(true);
  const latestRequest = useRef(0);
  const [statusFilter, setStatusFilter] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [error, setError] = useState("");
  const { can } = useCapabilities();
  const canCreateLoan = can("createLoan");

  const loadLoans = useCallback(async () => {
    const request = ++latestRequest.current;
    setLoadingLoans(true);
    setError("");
    setData(null);
    const params = new URLSearchParams({ limit: String(LOAN_QUEUE_PAGE_SIZE), offset: String(offset) });
    if (submittedSearch) params.set("search", submittedSearch);
    if (statusFilter) params.set("status", statusFilter);
    if (stateFilter) params.set("state", stateFilter);
    const qs = params.toString();
    try {
      const response = await api.get<LoansResponse>(`/api/v1/loans${qs ? `?${qs}` : ""}`);
      if (request !== latestRequest.current) return;
      // If the result set shrank since the last page, return to the current last page.
      if (offset > 0 && offset >= response.pagination.total) {
        const lastPage = Math.floor(Math.max(0, response.pagination.total - 1) / LOAN_QUEUE_PAGE_SIZE);
        setOffset(lastPage * LOAN_QUEUE_PAGE_SIZE);
        return;
      }
      setData(response);
    } catch {
      if (request === latestRequest.current) setError("Could not load loans.");
    } finally {
      if (request === latestRequest.current) setLoadingLoans(false);
    }
  }, [submittedSearch, statusFilter, stateFilter, offset]);

  useEffect(() => {
    void loadLoans();
    return () => { latestRequest.current++; };
  }, [loadLoans]);

  const fmt = (n: string | number) =>
    new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(Number(n));

  const newLoanLink = (
    <Link
      href="/loans/new"
      className="inline-flex min-h-[44px] items-center rounded-lg bg-[var(--grn)] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[var(--grn-lt)]"
    >
      + New Loan
    </Link>
  );

  const pagination = data ? loanQueuePage(data.pagination, data.loans.length) : null;

  const columns: Column<Loan>[] = [
    {
      key: "loan_number",
      header: "Loan #",
      render: (l) => (
        <Link href={`/loans/${l.id}`} className="font-medium text-[var(--royal)] hover:underline" onClick={(e) => e.stopPropagation()}>
          {l.loan_number}
        </Link>
      ),
    },
    { key: "borrower", header: "Borrower", render: (l) => `${l.borrower_last_name}, ${l.borrower_first_name}` },
    { key: "property_state", header: "State", render: (l) => l.property_state },
    { key: "loan_amount", header: "Amount", render: (l) => (l.loan_amount ? fmt(l.loan_amount) : "—") },
    { key: "status", header: "Stage", render: (l) => <StatusBadge status={l.status} /> },
    { key: "compliance_score", header: "Score", render: (l) => <ScoreBadge score={l.compliance_score} /> },
    {
      key: "docs",
      header: "Document gaps",
      render: (l) => {
        const summary = loanQueueSummary(l);
        return <Badge variant={summary.state === "missing" ? "amber" : "gray"}>{summary.label}</Badge>;
      },
    },
    {
      key: "action",
      header: "Next action",
      render: (l) => {
        const summary = loanQueueSummary(l);
        return (
          <Link
            href={summary.href}
            className="font-medium text-[var(--royal)] hover:underline"
            aria-label={`${summary.action} for loan ${l.loan_number}`}
            onClick={(event) => event.stopPropagation()}
          >
            {summary.action}
          </Link>
        );
      },
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Loan queue"
        description={data ? `${data.pagination.total} matching loans. Open a loan to verify its checklist and stage requirements.` : "Review stages and follow up on documented gaps."}
        actions={canCreateLoan && newLoanLink}
      />

      {/* Filters */}
      <div className="flex flex-wrap items-end gap-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const query = search.trim();
            if (query === submittedSearch && offset === 0) void loadLoans();
            else {
              setOffset(0);
              setSubmittedSearch(query);
            }
          }}
          className="flex gap-2"
        >
          <Input
            type="text"
            placeholder="Search loans…"
            aria-label="Search loans"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="min-w-[200px]"
          />
          <Button type="submit">Search</Button>
        </form>
        <Select aria-label="Filter by stage" value={statusFilter} onChange={(e) => { setOffset(0); setStatusFilter(e.target.value); }} className="w-auto">
          <option value="">All Stages</option>
          <option value="application">Application</option>
          <option value="processing">Processing</option>
          <option value="underwriting">Underwriting</option>
          <option value="closing">Closing</option>
          <option value="post_close">Post-Close</option>
        </Select>
        <Select aria-label="Filter by state" value={stateFilter} onChange={(e) => { setOffset(0); setStateFilter(e.target.value); }} className="w-auto">
          <option value="">All States</option>
          <option value="TX">Texas</option>
          <option value="CA">California</option>
          <option value="FL">Florida</option>
          <option value="NY">New York</option>
        </Select>
      </div>

      {loadingLoans && <p role="status" className="text-sm text-[var(--gray-500)]">Loading loans…</p>}
      {error && (
        <div role="alert" className="flex items-center gap-3 rounded-md bg-[var(--red-pl)] p-3 text-sm text-[var(--red)]">
          <span>{error}</span>
          <Button variant="secondary" onClick={() => void loadLoans()}>Retry</Button>
        </div>
      )}

      {/* Loan table */}
      {!loadingLoans && !error && data && <Card flush className="overflow-hidden">
        <Table
          columns={columns}
          data={data?.loans ?? []}
          rowKey={(l) => l.id}
          onRowClick={(l) => router.push(`/loans/${l.id}`)}
          caption="Loan queue"
          emptyState={
            <EmptyState
              icon={<span className="text-lg">📋</span>}
              title={submittedSearch || statusFilter || stateFilter ? "No matching loans" : "No loans yet"}
              description={submittedSearch || statusFilter || stateFilter ? "Change your search or filters to see more loans." : "Create your first loan application to start tracking compliance."}
              action={!submittedSearch && !statusFilter && !stateFilter && canCreateLoan ? newLoanLink : undefined}
            />
          }
        />
      </Card>}
      {pagination && pagination.last > 0 && (
        <nav aria-label="Loan queue pages" className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-[var(--gray-500)]" aria-live="polite">
            Showing {pagination.first}–{pagination.last} of {pagination.total} loans
          </p>
          <div className="flex gap-2">
            <Button variant="secondary" disabled={pagination.previousOffset === null} onClick={() => setOffset(pagination.previousOffset ?? 0)}>Previous</Button>
            <Button variant="secondary" disabled={pagination.nextOffset === null} onClick={() => setOffset(pagination.nextOffset ?? offset)}>Next</Button>
          </div>
        </nav>
      )}
    </div>
  );
}
