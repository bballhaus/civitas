"use client";

// v2 contracts page (Architecture-v2 § 12). Multi-file drag-and-drop upload +
// claim review list. Each upload runs the classifier → PII redactor → claim
// extractor pipeline server-side; nothing writes to the profile until accepted.

import { Suspense, useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { AppHeader } from "@/components/AppHeader";
import { MeshBackground } from "@/components/MeshBackground";

interface ContractRowData {
  id: string;
  documentType: string;
  contractStatus: string | null;
  originalFilename: string;
  extractedAt: string | null;
  piiRedactedCount: number | null;
  pendingClaims: number;
  acceptedClaims: number;
}

const DOC_TYPE_LABEL: Record<string, string> = {
  proposal: "Proposal",
  executed_contract: "Executed contract",
  capability_statement: "Capability statement",
  license_doc: "License",
  rfp_solicitation: "RFP (agency)",
  other: "Other",
};

const DOC_TYPE_TONE: Record<string, string> = {
  proposal: "bg-blue-50 text-blue-700 border-blue-200",
  executed_contract: "bg-emerald-50 text-emerald-700 border-emerald-200",
  capability_statement: "bg-violet-50 text-violet-700 border-violet-200",
  license_doc: "bg-amber-50 text-amber-700 border-amber-200",
  rfp_solicitation: "bg-red-50 text-red-700 border-red-200",
  other: "bg-slate-50 text-slate-600 border-slate-200",
};

export default function ContractsPage() {
  return (
    <Suspense fallback={null}>
      <ContractsPageInner />
    </Suspense>
  );
}

function ContractsPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const fromOnboarding = searchParams?.get("from") === "onboarding";
  const inputRef = useRef<HTMLInputElement>(null);
  const [contracts, setContracts] = useState<ContractRowData[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function load() {
    setLoading(true);
    try {
      const res = await fetch("/api/contracts/v2/list/", { cache: "no-store" });
      if (res.status === 401) {
        router.replace("/login");
        return;
      }
      if (!res.ok) throw new Error(`Failed to list contracts (${res.status})`);
      const data = await res.json();
      setContracts(data.contracts ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load contracts");
    } finally {
      setLoading(false);
    }
  }

  async function handleFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setUploading(true);
    setError(null);
    let lastSingleContractId: string | null = null;
    const errors: string[] = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setUploadProgress(`Processing ${i + 1} of ${files.length}: ${file.name}…`);
        const fd = new FormData();
        fd.append("document", file);
        const res = await fetch("/api/contracts/v2/", { method: "POST", body: fd });
        // The host rejects oversized files with a plain-text 413.
        const data = await res.json().catch(() => null);
        if (!res.ok || !data) {
          const reason = res.status === 413 ? "File is too large" : `Upload failed (${res.status})`;
          errors.push(`${file.name}: ${data?.error || reason}`);
          continue;
        }
        if (data.isRfpSolicitation) {
          const keep = window.confirm(
            `"${file.name}" looks like an agency's RFP, not a contractor proposal. We didn't extract any claims from it. Keep the file uploaded, or delete it?\n\nOK = keep, Cancel = delete.`,
          );
          if (!keep) {
            await fetch(`/api/contracts/${data.contractId}/`, { method: "DELETE" });
          }
          continue;
        }
        lastSingleContractId = data.contractId;
      }

      if (errors.length > 0) {
        setError(errors.join(" · "));
      }

      if (files.length === 1 && lastSingleContractId && errors.length === 0) {
        router.push(`/contracts/${lastSingleContractId}/review`);
        return;
      }

      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Upload failed");
    } finally {
      setUploading(false);
      setUploadProgress(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  }

  return (
    <div className="min-h-screen relative overflow-hidden bg-[#f5f9ff]">
      <MeshBackground />
      <AppHeader />

      <main className="relative max-w-5xl mx-auto px-6 md:px-10 py-10">
        {fromOnboarding && (
          <div className="mb-6 bg-gradient-to-r from-emerald-50 to-blue-50 border border-emerald-200 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div>
              <p className="text-sm font-bold text-slate-900">
                Boost your match accuracy &amp; proposal voice with past documents
              </p>
              <p className="text-xs text-slate-600 mt-0.5">
                Drop capability statements, past proposals, or licenses below — or skip straight to your live California RFP matches.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Link
                href="/onboarding"
                className="px-3.5 py-2 rounded-xl bg-white border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                ← Back to wizard
              </Link>
              <Link
                href="/matches"
                className="px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-xs font-semibold shadow-sm hover:bg-[#2d6fa0]"
              >
                Go to Matches →
              </Link>
            </div>
          </div>
        )}

        <div className="mb-6 flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold text-slate-900 mb-1">Contracts &amp; Documents</h1>
            <p className="text-slate-600 text-sm">
              Upload proposals, contracts, and capability statements. Each one gets classified,
              PII-redacted, and turned into reviewable claims — plus powers style-matched proposal drafts.
            </p>
          </div>
        </div>

        {/* Multi-file Drag & Drop Uploader */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (e.dataTransfer.files?.length) {
              void handleFiles(e.dataTransfer.files);
            }
          }}
          className={`mb-6 bg-white/80 backdrop-blur-sm rounded-2xl border-2 border-dashed transition-all p-6 shadow-lg shadow-slate-200/50 ${
            dragging
              ? "border-[#3C89C6] bg-blue-50/70"
              : "border-slate-300 hover:border-[#3C89C6]/60"
          }`}
        >
          <div className="flex items-center gap-4 flex-wrap">
            <span className="w-11 h-11 rounded-xl bg-gradient-to-br from-[#3C89C6] to-blue-600 flex items-center justify-center text-white shadow-md shrink-0">
              <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
              </svg>
            </span>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-slate-900">
                Drop one or more PDFs, DOCX, or TXT files here
              </p>
              <p className="text-xs text-slate-500 mt-0.5">
                {uploadProgress ?? "PII is automatically redacted before any LLM sees the text. Nothing writes to your profile until you approve."}
              </p>
            </div>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept=".pdf,.docx,.doc,.txt"
              onChange={(e) => {
                if (e.target.files?.length) void handleFiles(e.target.files);
              }}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={uploading}
              className="px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-sm font-semibold shadow-md shadow-[#3C89C6]/25 hover:bg-[#2d6fa0] disabled:opacity-50 disabled:cursor-not-allowed transition-all"
            >
              {uploading ? "Uploading…" : "Choose files"}
            </button>
          </div>
          {error && (
            <p className="mt-3 text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
              {error}
            </p>
          )}
        </div>

        {/* List */}
        {loading ? (
          <p className="text-sm text-slate-500">Loading…</p>
        ) : contracts.length === 0 ? (
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 p-8 text-center">
            <p className="text-slate-600 text-sm">
              No contracts uploaded yet. Drop a proposal, capability statement, or signed contract
              above to backfill your profile with verified evidence.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {contracts.map((c) => (
              <ContractRow key={c.id} c={c} />
            ))}
          </div>
        )}
      </main>
    </div>
  );
}

function ContractRow({ c }: { c: ContractRowData }) {
  const tone = DOC_TYPE_TONE[c.documentType] ?? DOC_TYPE_TONE.other;
  const label = DOC_TYPE_LABEL[c.documentType] ?? c.documentType;
  return (
    <Link
      href={`/contracts/${c.id}/review`}
      className="block bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-sm shadow-slate-200/50 hover:shadow-md hover:-translate-y-0.5 transition-all duration-200 ease-out p-4"
    >
      <div className="flex items-center gap-4">
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-slate-900 text-sm truncate">
            {c.originalFilename}
          </p>
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            <span className={`inline-flex items-center px-2 py-0.5 rounded-full border text-xs font-semibold ${tone}`}>
              {label}
            </span>
            {c.contractStatus && (
              <span className="text-xs text-slate-500">{c.contractStatus}</span>
            )}
            {(c.piiRedactedCount ?? 0) > 0 && (
              <span className="text-xs text-slate-400">
                {c.piiRedactedCount} PII redacted
              </span>
            )}
          </div>
        </div>
        <div className="text-right shrink-0">
          {c.pendingClaims > 0 ? (
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold">
              {c.pendingClaims} to review
            </span>
          ) : c.acceptedClaims > 0 ? (
            <span className="inline-flex items-center px-2.5 py-1 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-semibold">
              {c.acceptedClaims} accepted
            </span>
          ) : (
            <span className="text-xs text-slate-400">Reviewed</span>
          )}
        </div>
      </div>
    </Link>
  );
}
