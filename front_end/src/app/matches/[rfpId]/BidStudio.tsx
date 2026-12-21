"use client";

import { useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { trackEvent } from "@/lib/event-tracker";

interface ProfileSummary {
  companyName?: string | null;
  yearFounded?: number | null;
  employeeBand?: string | null;
  website?: string | null;
  naicsCodes?: string[] | null;
  primeVsSub?: string[] | null;
  govExperience?: string[] | null;
  specialties?: { value: string }[];
  capabilities?: { value: string }[];
  licenses?: { licenseClass: string; licenseNumber?: string | null; expiresOn?: string | null }[];
  certifications?: { displayName: string; kind: string }[];
  workAreas?: { name: string; kind: string; radiusMiles?: number | null }[];
  agencyRelationships?: { agencyDisplay: string; role: string }[];
}

interface BidStudioProps {
  rfpId: string;
  rfpTitle: string;
  rfpAgency: string | null;
  profile: ProfileSummary | null;
}

type StudioTab = "poe" | "proposal" | "factsheet";

async function downloadMarkdownAsDocx(markdown: string, filename: string) {
  const lines = markdown.split(/\r?\n/);
  const children: Paragraph[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      children.push(new Paragraph({ text: "" }));
      continue;
    }
    if (line.startsWith("### ")) {
      children.push(
        new Paragraph({
          text: line.slice(4).replace(/\*\*/g, ""),
          heading: HeadingLevel.HEADING_3,
          spacing: { before: 180, after: 80 },
        }),
      );
    } else if (line.startsWith("## ")) {
      children.push(
        new Paragraph({
          text: line.slice(3).replace(/\*\*/g, ""),
          heading: HeadingLevel.HEADING_2,
          spacing: { before: 240, after: 100 },
        }),
      );
    } else if (line.startsWith("# ")) {
      children.push(
        new Paragraph({
          text: line.slice(2).replace(/\*\*/g, ""),
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 260, after: 120 },
        }),
      );
    } else if (/^[-*]\s+/.test(line)) {
      const content = line.replace(/^[-*]\s+/, "");
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          children: parseInlineBold(content),
          spacing: { after: 60 },
        }),
      );
    } else {
      children.push(
        new Paragraph({
          children: parseInlineBold(line),
          spacing: { after: 100 },
        }),
      );
    }
  }

  const doc = new Document({
    sections: [{ properties: {}, children }],
  });
  const blob = await Packer.toBlob(doc);
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function parseInlineBold(text: string): TextRun[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts
    .filter(Boolean)
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**")) {
        return new TextRun({ text: part.slice(2, -2), bold: true });
      }
      return new TextRun({ text: part });
    });
}

function downloadTextFile(content: string, filename: string) {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48) || "document";
}

export function BidStudio({ rfpId, rfpTitle, rfpAgency, profile: initialProfile }: BidStudioProps) {
  const [activeTab, setActiveTab] = useState<StudioTab>("poe");
  const [v2Profile, setV2Profile] = useState<ProfileSummary | null>(initialProfile);

  // POE state
  const [poe, setPoe] = useState<string | null>(null);
  const [poeDate, setPoeDate] = useState<string | null>(null);
  const [poeLoading, setPoeLoading] = useState(false);
  const [poeFeedback, setPoeFeedback] = useState("");
  const [poeError, setPoeError] = useState<string | null>(null);

  // Proposal state
  const [proposal, setProposal] = useState<string | null>(null);
  const [proposalDate, setProposalDate] = useState<string | null>(null);
  const [proposalLoading, setProposalLoading] = useState(false);
  const [proposalFeedback, setProposalFeedback] = useState("");
  const [proposalError, setProposalError] = useState<string | null>(null);
  const [styleFilenames, setStyleFilenames] = useState<string[]>([]);
  const [usePastDocs, setUsePastDocs] = useState(true);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Load any previously saved POE & Proposal from Postgres on mount
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [poeRes, propRes, profRes] = await Promise.all([
          fetch(`/api/user/generated-poe/?rfp_id=${encodeURIComponent(rfpId)}`, {
            cache: "no-store",
          }),
          fetch(`/api/user/generated-proposal/?rfp_id=${encodeURIComponent(rfpId)}`, {
            cache: "no-store",
          }),
          fetch("/api/profile/", { cache: "no-store" }),
        ]);
        if (cancelled) return;
        if (profRes.ok) {
          const p = (await profRes.json()) as ProfileSummary;
          setV2Profile(p);
        }
        if (poeRes.ok) {
          const d = await poeRes.json();
          if (d.plan_of_execution) {
            setPoe(d.plan_of_execution);
            setPoeDate(d.generatedAt ?? null);
          }
        }
        if (propRes.ok) {
          const d = await propRes.json();
          if (d.proposal) {
            setProposal(d.proposal);
            setProposalDate(d.generatedAt ?? null);
          }
        }
      } catch {
        // Non-fatal
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rfpId]);

  const copyText = async (key: string, text: string) => {
    await navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 2000);
  };

  const generatePoe = async (isRefine = false) => {
    setPoeLoading(true);
    setPoeError(null);
    try {
      const res = await fetch("/api/generate-plan-of-execution/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rfpId,
          ...(isRefine && poe
            ? { currentPlan: poe, feedback: poeFeedback.trim() }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to generate plan");
      setPoe(data.plan);
      setPoeDate(data.generatedAt ?? new Date().toISOString());
      setPoeFeedback("");
      trackEvent("rfp_section_expanded", { rfpId, section: "bid_studio_poe" });
    } catch (e) {
      setPoeError(e instanceof Error ? e.message : "Generation failed");
    } finally {
      setPoeLoading(false);
    }
  };

  const generateProposal = async (isRefine = false) => {
    setProposalLoading(true);
    setProposalError(null);
    try {
      const res = await fetch("/api/generate-proposal/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rfpId,
          usePastDocuments: usePastDocs,
          ...(isRefine && proposal
            ? { currentProposal: proposal, feedback: proposalFeedback.trim() }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to generate proposal");
      setProposal(data.proposal);
      setProposalDate(data.generatedAt ?? new Date().toISOString());
      if (Array.isArray(data.styleFilenames)) setStyleFilenames(data.styleFilenames);
      setProposalFeedback("");
      trackEvent("rfp_section_expanded", { rfpId, section: "bid_studio_proposal" });
    } catch (e) {
      setProposalError(e instanceof Error ? e.message : "Generation failed");
    } finally {
      setProposalLoading(false);
    }
  };

  const factBlocks = buildFactSheetBlocks(v2Profile);
  const allFactSheetText = factBlocks.map((b) => `${b.title}\n${b.body}`).join("\n\n");

  return (
    <section className="mt-6 bg-white/85 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50 border-l-4 border-l-indigo-500 overflow-hidden">
      <div className="px-6 py-4 bg-gradient-to-r from-indigo-50/80 via-blue-50/60 to-white border-b border-slate-100 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-sm font-bold text-slate-900 uppercase tracking-wider">
            Bid Studio
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Decide faster, draft in your company&apos;s voice, and copy verified company details into bid forms.
          </p>
        </div>
        <div
          role="tablist"
          aria-label="Bid Studio sections"
          className="inline-flex rounded-xl bg-slate-100 p-1 text-xs font-semibold shrink-0"
        >
          {(
            [
              { id: "poe", label: "Bid / No-Bid Plan" },
              { id: "proposal", label: "Proposal Draft" },
              { id: "factsheet", label: "Form Auto-Fill" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={activeTab === t.id}
              onClick={() => setActiveTab(t.id)}
              className={`px-3 py-1.5 rounded-lg transition-all ${
                activeTab === t.id
                  ? "bg-white text-indigo-700 shadow-sm"
                  : "text-slate-600 hover:text-slate-900"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="p-6">
        {/* TAB 1: BID / NO-BID POE */}
        {activeTab === "poe" && (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Bid / No-Bid Plan of Execution
                </h3>
                <p className="text-xs text-slate-500">
                  Separates what you already qualify for from concrete gaps &amp; actions needed before deadline.
                  {poeDate && ` · Saved ${new Date(poeDate).toLocaleString()}`}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {poe && (
                  <>
                    <button
                      type="button"
                      onClick={() => void copyText("poe", poe)}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      {copiedKey === "poe" ? "Copied!" : "Copy"}
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadTextFile(poe, `poe-${slugify(rfpTitle)}.md`)}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      .md
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void downloadMarkdownAsDocx(poe, `poe-${slugify(rfpTitle)}.docx`)
                      }
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      .docx
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={poeLoading}
                  onClick={() => void generatePoe(false)}
                  className="px-4 py-2 rounded-xl bg-[#3C89C6] text-white text-xs font-semibold shadow-sm hover:bg-[#2d6fa0] disabled:opacity-50 transition-colors"
                >
                  {poeLoading
                    ? "Generating plan…"
                    : poe
                      ? "Regenerate Plan"
                      : "Generate Bid / No-Bid Plan"}
                </button>
              </div>
            </div>

            {poeError && (
              <p className="mb-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {poeError}
              </p>
            )}

            {poe ? (
              <>
                <div className="generated-doc bg-slate-50/70 border border-slate-200/70 rounded-xl p-5">
                  <ReactMarkdown>{poe}</ReactMarkdown>
                </div>
                <div className="mt-4 flex gap-2">
                  <input
                    type="text"
                    value={poeFeedback}
                    onChange={(e) => setPoeFeedback(e.target.value)}
                    placeholder="Refine plan (e.g., 'Assume we team with a DVBE subcontractor for electrical work')…"
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-[#3C89C6]"
                  />
                  <button
                    type="button"
                    disabled={poeLoading || !poeFeedback.trim()}
                    onClick={() => void generatePoe(true)}
                    className="px-4 py-2 rounded-lg bg-slate-800 text-white text-xs font-semibold hover:bg-slate-900 disabled:opacity-40 transition-colors"
                  >
                    Refine
                  </button>
                </div>
              </>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/50 p-6 text-center">
                <p className="text-sm text-slate-600">
                  Generate an internal Bid/No-Bid Plan of Execution tailored to{" "}
                  <span className="font-semibold text-slate-800">
                    {rfpAgency ?? "this agency"}
                  </span>{" "}
                  and your verified profile.
                </p>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: STYLE-MATCHED PROPOSAL DRAFT */}
        {activeTab === "proposal" && (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Style-Matched Proposal Draft
                </h3>
                <p className="text-xs text-slate-500">
                  Drafts a structured response grounded in your verified profile &amp; past uploaded documents.
                  {proposalDate && ` · Saved ${new Date(proposalDate).toLocaleString()}`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex items-center gap-1.5 text-xs text-slate-600 mr-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={usePastDocs}
                    onChange={(e) => setUsePastDocs(e.target.checked)}
                    className="rounded text-[#3C89C6]"
                  />
                  <span>Match my past docs style</span>
                </label>
                {proposal && (
                  <>
                    <button
                      type="button"
                      onClick={() => void copyText("proposal", proposal)}
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      {copiedKey === "proposal" ? "Copied!" : "Copy"}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        downloadTextFile(proposal, `proposal-${slugify(rfpTitle)}.md`)
                      }
                      className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50"
                    >
                      .md
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void downloadMarkdownAsDocx(
                          proposal,
                          `proposal-${slugify(rfpTitle)}.docx`,
                        )
                      }
                      className="px-3 py-1.5 rounded-lg border border-emerald-200 bg-emerald-50 text-xs font-semibold text-emerald-700 hover:bg-emerald-100"
                    >
                      Export Word (.docx)
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={proposalLoading}
                  onClick={() => void generateProposal(false)}
                  className="px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-semibold shadow-sm hover:bg-indigo-700 disabled:opacity-50 transition-colors"
                >
                  {proposalLoading
                    ? "Drafting proposal…"
                    : proposal
                      ? "Regenerate Draft"
                      : "Generate Proposal Draft"}
                </button>
              </div>
            </div>

            {styleFilenames.length > 0 && (
              <div className="mb-3 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                Voice &amp; formatting matched from your uploaded documents:{" "}
                <span className="font-semibold">{styleFilenames.join(", ")}</span>
              </div>
            )}

            {proposalError && (
              <p className="mb-3 text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2">
                {proposalError}
              </p>
            )}

            {proposal ? (
              <>
                <div className="generated-doc bg-slate-50/70 border border-slate-200/70 rounded-xl p-5">
                  <ReactMarkdown>{proposal}</ReactMarkdown>
                </div>
                <div className="mt-4 flex gap-2">
                  <input
                    type="text"
                    value={proposalFeedback}
                    onChange={(e) => setProposalFeedback(e.target.value)}
                    placeholder="Refine draft (e.g., 'Make executive summary shorter and emphasize Bay Area local crew')…"
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  />
                  <button
                    type="button"
                    disabled={proposalLoading || !proposalFeedback.trim()}
                    onClick={() => void generateProposal(true)}
                    className="px-4 py-2 rounded-lg bg-slate-800 text-white text-xs font-semibold hover:bg-slate-900 disabled:opacity-40 transition-colors"
                  >
                    Refine
                  </button>
                </div>
              </>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 bg-slate-50/50 p-6 text-center">
                <p className="text-sm text-slate-600">
                  Generate a structured first draft tailored to this RFP. Never fabricates projects — marks
                  bracketed placeholders where you should drop in client references.
                </p>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: FORM AUTO-FILL / COMPANY FACT SHEET */}
        {activeTab === "factsheet" && (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Bid Form Auto-Fill Packet
                </h3>
                <p className="text-xs text-slate-500">
                  Copy-paste verified company information into repetitive agency addendums &amp; vendor questionnaires.
                </p>
              </div>
              <button
                type="button"
                onClick={() => void copyText("all-facts", allFactSheetText)}
                className="px-4 py-2 rounded-xl bg-slate-800 text-white text-xs font-semibold hover:bg-slate-900 transition-colors"
              >
                {copiedKey === "all-facts" ? "Copied full packet!" : "Copy full packet"}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {factBlocks.map((block) => (
                <div
                  key={block.key}
                  className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 flex flex-col"
                >
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
                      {block.title}
                    </h4>
                    <button
                      type="button"
                      onClick={() => void copyText(block.key, block.body)}
                      className="px-2 py-0.5 rounded border border-slate-200 bg-white text-[11px] font-semibold text-slate-600 hover:text-[#3C89C6] hover:border-[#3C89C6]"
                    >
                      {copiedKey === block.key ? "Copied!" : "Copy"}
                    </button>
                  </div>
                  <pre className="text-xs text-slate-700 whitespace-pre-wrap font-sans leading-relaxed">
                    {block.body}
                  </pre>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function buildFactSheetBlocks(profile: ProfileSummary | null) {
  if (!profile) {
    return [
      {
        key: "empty",
        title: "Profile not loaded",
        body: "Complete your profile on /profile/v2 to populate copy-ready bid form blocks.",
      },
    ];
  }

  const identityLines = [
    `Legal / Company Name: ${profile.companyName || "—"}`,
    `Year Founded: ${profile.yearFounded || "—"}`,
    `Team Size: ${profile.employeeBand || "—"}`,
    `Website: ${profile.website || "—"}`,
    `Contracting Role: ${(profile.primeVsSub ?? []).join(", ") || "—"}`,
    `Gov Experience: ${(profile.govExperience ?? []).join(", ") || "—"}`,
  ].join("\n");

  const naicsLines = [
    `NAICS Codes: ${(profile.naicsCodes ?? []).join(", ") || "—"}`,
    `Core Specialties: ${(profile.specialties ?? []).map((s) => s.value).join(", ") || "—"}`,
    `Capabilities: ${(profile.capabilities ?? []).map((c) => c.value).join(", ") || "—"}`,
  ].join("\n");

  const nowMs = Date.now();
  const activeLicenses = (profile.licenses ?? []).filter((l) => {
    if (!l.expiresOn) return true;
    const t = new Date(l.expiresOn).getTime();
    return Number.isNaN(t) || t >= nowMs;
  });
  const expiredLicenses = (profile.licenses ?? []).filter((l) => {
    if (!l.expiresOn) return false;
    const t = new Date(l.expiresOn).getTime();
    return !Number.isNaN(t) && t < nowMs;
  });

  const formatLicense = (l: NonNullable<ProfileSummary["licenses"]>[number]) =>
    `${l.licenseClass}${l.licenseNumber ? ` (#${l.licenseNumber})` : ""}${
      l.expiresOn ? ` exp ${l.expiresOn}` : ""
    }`;

  const credLines = [
    `Active Licenses: ${
      activeLicenses.length > 0
        ? activeLicenses.map(formatLicense).join("; ")
        : "None listed"
    }`,
    ...(expiredLicenses.length > 0
      ? [`Expired Licenses (do not submit as active): ${expiredLicenses.map(formatLicense).join("; ")}`]
      : []),
    `Certifications: ${
      (profile.certifications ?? []).length > 0
        ? (profile.certifications ?? []).map((c) => c.displayName).join(", ")
        : "None listed"
    }`,
  ].join("\n");

  const geoAgencyLines = [
    `Service Areas: ${
      (profile.workAreas ?? []).length > 0
        ? (profile.workAreas ?? [])
            .map((w) => `${w.name}${w.radiusMiles ? ` (${w.radiusMiles} mi)` : ""}`)
            .join(", ")
        : "—"
    }`,
    `Past Agency Relationships: ${
      (profile.agencyRelationships ?? []).length > 0
        ? (profile.agencyRelationships ?? [])
            .map((a) => `${a.agencyDisplay} (${a.role})`)
            .join(", ")
        : "None listed"
    }`,
  ].join("\n");

  return [
    { key: "identity", title: "Vendor Identity", body: identityLines },
    { key: "naics", title: "NAICS & Capabilities", body: naicsLines },
    { key: "credentials", title: "Licenses & Certifications", body: credLines },
    { key: "geo", title: "Service Areas & Agency History", body: geoAgencyLines },
  ];
}
