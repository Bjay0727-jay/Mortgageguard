"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api, saveBlob } from "@/lib/api";
import { useCapabilities } from "@/lib/capabilities";
import { InsufficientPermission } from "@/components/insufficient-permission";
import {
  PACKET_TYPES,
  packetTypeFields,
  buildGenerateRequest,
  canGenerate,
  packetStatusVariant,
  summaryStatusVariant,
  packetFormats,
  type PacketType,
  type GenerateForm,
} from "@/lib/evidence-packets";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Select,
  Table,
  useToast,
  type Column,
} from "@/components/ui";

interface PacketRow {
  id: string;
  packet_key: string;
  packet_type: string;
  title: string;
  status: string;
  generated_at: string;
  generated_by?: string | null;
  warning_count: number;
  blocker_count: number;
  hash?: string | null;
}

interface PacketSummary { status: string; blockerCount: number; warningCount: number; }
type GeneratedRecord = Pick<PacketRow, "id" | "title" | "status">;
type GeneratedPacket = GeneratedRecord & { summary: PacketSummary };

interface LoanOption {
  id: string;
  loan_number: string;
  borrower_last_name: string;
  borrower_first_name: string;
}

type ListState = "loading" | "ready" | "unavailable";
type LinkedLoanState =
  | { id: string; status: "unavailable" }
  | { id: string; status: "ready"; loan: LoanOption };

export default function EvidencePacketsPage() {
  const { can } = useCapabilities();
  const { toast } = useToast();
  const searchParams = useSearchParams();
  const initialType = (["loan", "programs", "reporting", "examination"] as const).find((t) => t === searchParams.get("type")) ?? "loan";
  const initialLoanId = searchParams.get("loanId") ?? undefined;
  const [packets, setPackets] = useState<PacketRow[]>([]);
  const [latestPacket, setLatestPacket] = useState<GeneratedPacket | null>(null);
  const [loans, setLoans] = useState<LoanOption[]>([]);
  const [loanListState, setLoanListState] = useState<ListState>("loading");
  const [linkedLoan, setLinkedLoan] = useState<LinkedLoanState | null>(null);
  const [loanRetry, setLoanRetry] = useState(0);
  const canGeneratePackets = can("generateEvidencePackets");
  const listedLinkedLoan = loans.some((item) => item.id === initialLoanId);
  const resolvedLink = linkedLoan?.id === initialLoanId ? linkedLoan : null;
  const loanLinkState = !initialLoanId || listedLinkedLoan ? "ready" : resolvedLink?.status ?? "loading";
  const loanOptions = !listedLinkedLoan && resolvedLink?.status === "ready" ? [resolvedLink.loan, ...loans] : loans;
  const [error, setError] = useState("");
  const [detail, setDetail] = useState<any | null>(null);

  const load = useCallback(() => {
    api.get<{ packets: PacketRow[] }>("/api/v1/evidence-packets").then((d) => setPackets(d.packets)).catch((e) => setError(e.message));
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!canGeneratePackets) return;
    let current = true;
    api.get<{ loans: LoanOption[] }>("/api/v1/loans?limit=100")
      .then((d) => {
        if (!current) return;
        setLoans(d.loans);
        setLoanListState("ready");
      })
      .catch(() => { if (current) setLoanListState("unavailable"); });
    return () => { current = false; };
  }, [canGeneratePackets, loanRetry]);

  useEffect(() => {
    if (!canGeneratePackets || !initialLoanId || listedLinkedLoan || loanListState === "loading") return;
    let current = true;
    api.get<{ loan: LoanOption }>(`/api/v1/loans/${encodeURIComponent(initialLoanId)}`)
      .then(({ loan }) => {
        if (!current) return;
        setLinkedLoan(loan?.id === initialLoanId
          ? { id: initialLoanId, status: "ready", loan }
          : { id: initialLoanId, status: "unavailable" });
      })
      .catch(() => { if (current) setLinkedLoan({ id: initialLoanId, status: "unavailable" }); });
    return () => { current = false; };
  }, [canGeneratePackets, initialLoanId, listedLinkedLoan, loanListState, loanRetry]);

  function retryLoans() {
    setLoanListState("loading");
    setLinkedLoan(null);
    setLoanRetry((n) => n + 1);
  }

  if (!can("viewEvidencePackets")) return <InsufficientPermission />;

  async function downloadPacket(id: string, format: "json" | "html") {
    try {
      const blob = await api.download(`/api/v1/evidence-packets/${id}/download?format=${format}`);
      saveBlob(blob, `evidence-packet-${id}.${format}`);
    } catch (e: any) {
      setError(e.message || "Download failed");
    }
  }

  async function viewPacket(id: string) {
    setError("");
    try {
      const blob = await api.download(`/api/v1/evidence-packets/${id}/download?format=json`);
      setDetail(JSON.parse(await blob.text()));
    } catch (e: any) {
      setError(e.message || "Could not load packet");
    }
  }

  async function deletePacket(id: string) {
    try {
      await api.delete(`/api/v1/evidence-packets/${id}`);
      setLatestPacket((current) => current?.id === id ? null : current);
      load();
      toast({ variant: "success", title: "Packet deleted", description: "The evidence packet was removed from history." });
    } catch (e: any) {
      setError(e.message || "Delete failed");
    }
  }

  const columns: Column<PacketRow>[] = [
    { key: "title", header: "Packet", render: (p) => <span className="font-medium text-[var(--gray-900)]">{p.title}<span className="block font-normal text-xs text-[var(--gray-600)]">Packet {p.id.slice(0, 8)}</span></span> },
    { key: "packet_type", header: "Type", render: (p) => <span className="capitalize text-[var(--gray-600)]">{p.packet_type}</span> },
    { key: "generated_at", header: "Generated", render: (p) => String(p.generated_at).slice(0, 16).replace("T", " ") },
    { key: "status", header: "Status", render: (p) => <Badge variant={packetStatusVariant(p.status)}>{p.status}</Badge> },
    { key: "warnings", header: "Warnings", render: (p) => p.warning_count ?? 0 },
    { key: "blockers", header: "Blockers", render: (p) => <span className={p.blocker_count ? "font-semibold text-[var(--red)]" : ""}>{p.blocker_count ?? 0}</span> },
    {
      key: "actions",
      header: "Actions",
      render: (p) => (
        <div data-packet-id={p.id} className="flex flex-wrap gap-1.5">
          {packetFormats(p.status).length > 0 && can("downloadEvidencePackets") && (
            <>
              <Button size="sm" variant="secondary" onClick={() => viewPacket(p.id)}>View</Button>
              <Button size="sm" variant="secondary" onClick={() => downloadPacket(p.id, "json")}>JSON</Button>
              <Button size="sm" variant="secondary" onClick={() => downloadPacket(p.id, "html")}>HTML</Button>
            </>
          )}
          {can("deleteEvidencePackets") && (
            <Button size="sm" variant="danger" onClick={() => deletePacket(p.id)}>Delete</Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <div className="space-y-6">
      <PageHeader title="Evidence Packets" description="Generate and review evidence summaries for loans, programs, reporting, and examination preparation." />
      {error && <div role="alert" className="rounded-md bg-[var(--red-pl)] p-3 text-sm text-[var(--red)]">{error}</div>}

      {canGeneratePackets && (
        <GeneratePanel
          key={JSON.stringify([initialType, initialLoanId])}
          loans={loanOptions}
          loanListState={loanListState}
          loanLinkState={loanLinkState}
          initialType={initialType}
          initialLoanId={initialLoanId}
          onRetryLoans={retryLoans}
          onGenerated={(record) => { setLatestPacket(record); load(); }}
          onError={setError}
          toast={toast}
        />
      )}

      {latestPacket && packetFormats(latestPacket.status).length > 0 && can("downloadEvidencePackets") && (
        <section aria-labelledby="latest-evidence-packet">
          <Card className="flex flex-wrap items-center justify-between gap-4">
            <div className="min-w-0">
              <h2 id="latest-evidence-packet" className="font-semibold text-[var(--royal)]">Last confirmed packet</h2>
              <p className="break-words text-sm text-[var(--gray-900)]">{latestPacket.title}</p>
              <p className="text-xs text-[var(--gray-600)]">Packet {latestPacket.id.slice(0, 8)}</p>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <Badge variant={summaryStatusVariant(latestPacket.summary.status)}>{latestPacket.summary.status}</Badge>
                <p className="text-xs text-[var(--gray-700)]">
                  Working summary · {latestPacket.summary.blockerCount} {latestPacket.summary.blockerCount === 1 ? "blocker" : "blockers"} · {latestPacket.summary.warningCount} {latestPacket.summary.warningCount === 1 ? "warning" : "warnings"}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="sm" onClick={() => downloadPacket(latestPacket.id, "json")}>Download JSON</Button>
              <Button variant="secondary" size="sm" onClick={() => downloadPacket(latestPacket.id, "html")}>Download HTML</Button>
            </div>
          </Card>
        </section>
      )}

      <Card flush className="overflow-hidden">
        <Table
          columns={columns}
          data={packets}
          rowKey={(p) => p.id}
          caption="Evidence packet history"
          emptyState={<EmptyState icon={<span className="text-lg">📦</span>} title="No evidence packets yet" description="Generate a packet above to start your export history." />}
        />
      </Card>

      {detail && <PacketDetailModal packet={detail} onClose={() => setDetail(null)} />}
    </div>
  );
}

function GeneratePanel({ loans, loanListState, loanLinkState, initialType, initialLoanId, onRetryLoans, onGenerated, onError, toast }: {
  loans: LoanOption[];
  loanListState: ListState;
  loanLinkState: ListState;
  initialType: PacketType;
  initialLoanId?: string;
  onRetryLoans: () => void;
  onGenerated: (record: GeneratedPacket | null) => void;
  onError: (m: string) => void;
  toast: (o: any) => number;
}) {
  const [type, setType] = useState<PacketType>(initialType);
  const [form, setForm] = useState<GenerateForm>({ jurisdiction: "TX", loanId: initialLoanId });
  const [generating, setGenerating] = useState(false);
  const pending = useRef<{ path: string; body: Record<string, unknown> } | null>(null);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const busy = useRef(false);
  const fields = packetTypeFields(type);
  const selectedLoan = loans.find((item) => item.id === form.loanId);
  const awaitingLinkedLoan = Boolean(initialLoanId && form.loanId === initialLoanId && !selectedLoan);
  const ready = canGenerate(type, form) && (!fields.loanSelector || Boolean(selectedLoan));

  function set<K extends keyof GenerateForm>(key: K, value: GenerateForm[K]) {
    setForm((f) => ({ ...f, [key]: value }));
  }

  async function generate() {
    if ((!ready && !pending.current) || busy.current) return;
    busy.current = true;
    setGenerating(true);
    onError("");
    try {
      if (!pending.current) {
        const request = buildGenerateRequest(type, form);
        pending.current = { path: request.path, body: { ...request.body, requestId: crypto.randomUUID() } };
      }
      const { path, body } = pending.current;
      const res = await api.post<{ record?: GeneratedRecord; packet: { title: string; summary: PacketSummary } }>(path, body);
      pending.current = null;
      setUnconfirmed(false);
      onGenerated(res.record?.id ? { ...res.record, summary: res.packet.summary } : null);
      toast({ variant: res.packet.summary.blockerCount > 0 ? "error" : "success", title: "Packet generated", description: `${res.packet.title} — ${res.packet.summary.status} (${res.packet.summary.blockerCount} blockers, ${res.packet.summary.warningCount} warnings).` });
    } catch (e: any) {
      setUnconfirmed(true);
      onError(`Could not confirm a new packet. Any last confirmed packet is unchanged. ${e.message || ""}`.trim());
    } finally {
      busy.current = false;
      setGenerating(false);
    }
  }

  return (
    <Card className="space-y-4">
      <h2 className="text-lg font-bold text-[var(--royal)]">Generate packet</h2>
      {type === "loan" && (
        <p className="text-sm text-[var(--gray-600)]">
          Working evidence summary for one loan. It contains borrower details, not copies of the original loan documents.
        </p>
      )}
      <fieldset disabled={generating || unconfirmed} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Select label="Packet type" value={type} onChange={(e) => setType(e.target.value as PacketType)}>
          {PACKET_TYPES.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
        </Select>
        {fields.loanSelector && (
          <div>
            <Select
              label="Loan"
              value={selectedLoan?.id ?? ""}
              hint={awaitingLinkedLoan && loanLinkState === "loading" ? "Loading the linked loan…" : undefined}
              error={awaitingLinkedLoan && loanLinkState === "unavailable" ? "Could not load the linked loan. Retry or choose a loan from the list." : undefined}
              onChange={(e) => set("loanId", e.target.value)}
            >
              <option value="">Select a loan…</option>
              {loans.map((l) => <option key={l.id} value={l.id}>{l.loan_number || l.id} — {l.borrower_last_name}, {l.borrower_first_name}</option>)}
            </Select>
            {loanListState === "unavailable" && <p role="status" className="mt-1 text-sm text-[var(--gray-600)]">Could not load the recent loan list.</p>}
            {(loanListState === "unavailable" || (awaitingLinkedLoan && loanLinkState === "unavailable")) && (
              <Button variant="secondary" size="sm" className="mt-2" onClick={onRetryLoans}>Retry loan loading</Button>
            )}
          </div>
        )}
        {fields.jurisdiction && (
          <Select label="Jurisdiction" value={form.jurisdiction || "TX"} onChange={(e) => set("jurisdiction", e.target.value)}>
            <option value="TX">TX</option>
          </Select>
        )}
        {fields.dateRange && (
          <>
            <Input label="Period start" type="date" value={form.periodStart || ""} onChange={(e) => set("periodStart", e.target.value)} />
            <Input label="Period end" type="date" value={form.periodEnd || ""} onChange={(e) => set("periodEnd", e.target.value)} />
          </>
        )}
      </div>
      <div className="flex flex-wrap gap-4 text-sm text-[var(--gray-700)]">
        {fields.includeDocuments && <Toggle label="Include document inventory" checked={form.includeDocuments !== false} onChange={(v) => set("includeDocuments", v)} />}
        {fields.includeAuditTrail && <Toggle label="Include audit trail" checked={form.includeAuditTrail !== false} onChange={(v) => set("includeAuditTrail", v)} />}
        {fields.includeRegulatorySources && <Toggle label="Include regulatory sources" checked={form.includeRegulatorySources !== false} onChange={(v) => set("includeRegulatorySources", v)} />}
        {fields.includeReceipts && <Toggle label="Include receipts" checked={form.includeReceipts !== false} onChange={(v) => set("includeReceipts", v)} />}
        {fields.includeRecommendedPrograms && <Toggle label="Include recommended programs" checked={!!form.includeRecommendedPrograms} onChange={(v) => set("includeRecommendedPrograms", v)} />}
      </div>
      </fieldset>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={generate} loading={generating} disabled={!ready && !unconfirmed}>{unconfirmed ? "Retry same packet" : "Generate packet"}</Button>
        {unconfirmed && <Button variant="secondary" disabled={generating} onClick={() => {
          pending.current = null; setUnconfirmed(false);
          onError("Previous packet outcome remains unconfirmed. Check packet history before generating another.");
        }}>Prepare different packet</Button>}
      </div>
      {unconfirmed && <p role="status" className="text-sm text-[var(--gray-600)]">Retry uses the original request and does not create another confirmed packet.</p>}
    </Card>
  );
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="accent-[var(--royal)]" />
      {label}
    </label>
  );
}

function PacketDetailModal({ packet, onClose }: { packet: any; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} size="xl" title={packet.title} description={`Packet ${packet.packetId}`}>
      <div className="space-y-4 text-sm">
        <div className="flex flex-wrap gap-2">
          <Badge variant={summaryStatusVariant(packet.summary?.status)}>{packet.summary?.status}</Badge>
          <span className="text-[var(--gray-600)]">{packet.summary?.satisfiedItems}/{packet.summary?.totalItems} satisfied · {packet.summary?.warningCount} warnings · {packet.summary?.blockerCount} blockers</span>
        </div>

        {packet.blockers?.length > 0 && (
          <div className="rounded-md bg-[var(--red-pl)] p-3 text-[var(--red)]">
            <p className="font-semibold">Blockers</p>
            <ul className="mt-1 list-disc pl-5">{packet.blockers.map((b: any, i: number) => <li key={i}>{b.message}</li>)}</ul>
          </div>
        )}
        {packet.warnings?.length > 0 && (
          <div className="rounded-md bg-[var(--amber-pl,#FEF3C7)] p-3 text-[var(--amber,#92400E)]">
            <p className="font-semibold">Warnings</p>
            <ul className="mt-1 list-disc pl-5">{packet.warnings.map((w: any, i: number) => <li key={i}>{w.message}</li>)}</ul>
          </div>
        )}

        {packet.sections?.map((s: any) => (
          <div key={s.key} className="rounded-lg border border-[var(--gray-200)]">
            <div className="flex items-center justify-between border-b border-[var(--gray-100)] bg-[var(--gray-50)] px-3 py-2">
              <span className="font-semibold text-[var(--gray-800)]">{s.title}</span>
              <Badge variant={s.status === "blocked" ? "red" : s.status === "warning" || s.status === "incomplete" ? "amber" : s.status === "complete" ? "green" : "gray"}>{s.status}</Badge>
            </div>
            <div className="px-3 py-2 text-xs text-[var(--gray-600)]">
              {s.items?.length ? <pre className="overflow-x-auto whitespace-pre-wrap break-words">{JSON.stringify(s.items, null, 2)}</pre> : <span className="text-[var(--gray-400)]">No items.</span>}
            </div>
          </div>
        ))}

        <p className="text-xs text-[var(--gray-400)]">Integrity hash: {packet.hash}</p>
      </div>
    </Modal>
  );
}
