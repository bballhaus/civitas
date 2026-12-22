import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { chatCompletion } from "@/lib/llm";
import { promptFacts } from "@/lib/prompt-facts";
import { getAuthenticatedUser } from "@/lib/auth";
import { recordEvent, recordError } from "@/lib/event-log";
import { db } from "@/db/client";
import { rfpCache } from "@/db/schema";
import { getFullProfile } from "@/db/queries/profile";
import { matchV2 } from "@/lib/matching-v2";
import { saveGeneratedDocument } from "@/lib/generated-docs";
import { eligibilityForPrompt, profileForPrompt, rfpForPrompt } from "@/lib/prompt-context";

export const runtime = "nodejs";
export const maxDuration = 60;

const PROMPT = `You are an expert government contracting capture strategist creating an INTERNAL Bid/No-Bid Plan of Execution for a contractor considering pursuing an RFP. This is an internal decision & readiness brief — NOT a proposal to submit.

You will be given:
1) Complete RFP information (title, agency, description, deliverables, deadlines, estimated value, location, NAICS codes, required licenses/certifications, set-asides, incumbent info)
2) The contractor's verified company profile
3) The deterministic match score breakdown and any hard-gate failures

Your task: Write a crisp, candid Bid/No-Bid Plan of Execution in Markdown with these exact sections:

## 1. Bid / No-Bid Verdict
Give a direct recommendation: **Strong Bid**, **Conditional Bid (Prime)**, **Consider Subcontracting / Teaming**, or **No-Bid** — with a 2–3 sentence rationale referencing eligibility, competitive posture (including incumbent risk if any), and deadline feasibility.

## 2. What You Already Qualify For
Bullet-point every requirement your company ALREADY satisfies based on your profile (capabilities, NAICS, licenses, certifications, service area, agency history). Be concrete and factual.

## 3. What You Need to Qualify (Gaps & Action Items)
Clearly separate requirements you do NOT currently meet. For EACH gap, list:
- **Gap**: What the RFP requires that is missing or partial
- **Action**: Decisive real-world action ("Obtain...", "Partner with a licensed...", "Verify with agency during Q&A...") — NEVER tell the user to "update your profile" or edit software fields
- **Priority & Effort**: Critical / High / Medium + realistic timeline before deadline

## 4. Compliance & Submission Checklist
Bullet-point concrete bid-prep items: mandatory forms, bonding/insurance checks, Q&A deadline, pre-bid meeting/site visit if listed, past performance references, and pricing/estimating inputs.

## 5. Execution Phases & Key Risks
High-level post-award delivery phases (kickoff, mobilization, core deliverables, closeout) and top 2–3 operational/competitive risks with mitigations.

Rules:
- Always address the reader as "you" / "your company". Never say "the contractor" or "the company".
- Be candid and practical — contractors value honesty about whether a bid is worth 8+ hours of prep time.
- Aim for ~750–1100 words.`;

const REFINE_PROMPT = `You are an expert government contracting consultant. The user has received a draft Bid/No-Bid Plan of Execution and provided feedback. Produce the complete revised Plan of Execution in Markdown incorporating their feedback. Always address the reader as "you" and "your company" — never "the company" or "the contractor".`;

export async function POST(req: Request) {
  const auth = await getAuthenticatedUser(req);
  if (!auth) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  try {
    const body = await req.json();
    const {
      rfpId,
      rfp: providedRfp,
      profile: providedProfile,
      currentPlan,
      feedback,
    }: {
      rfpId?: string;
      rfp?: Record<string, unknown>;
      profile?: Record<string, unknown> | null;
      currentPlan?: string;
      feedback?: string;
    } = body;

    const resolvedRfpId =
      rfpId ?? (typeof providedRfp?.id === "string" ? providedRfp.id : undefined);

    let rfpRow: typeof rfpCache.$inferSelect | null = null;
    if (resolvedRfpId) {
      const [row] = await db
        .select()
        .from(rfpCache)
        .where(eq(rfpCache.id, resolvedRfpId))
        .limit(1);
      if (row) rfpRow = row;
    }

    const rfpContext: Record<string, unknown> | null =
      providedRfp ?? (rfpRow ? rfpForPrompt(rfpRow) : null);

    if (!rfpContext) {
      return NextResponse.json(
        { error: "rfp or valid rfpId is required" },
        { status: 400 },
      );
    }

    const fullProfile = await getFullProfile(auth.userId);
    const profileContext =
      providedProfile ?? (fullProfile ? profileForPrompt(fullProfile) : null);
    const eligibility =
      fullProfile && rfpRow ? `\n\n${eligibilityForPrompt(fullProfile, rfpRow)}` : "";

    const matchSummary =
      fullProfile && rfpRow ? matchV2(fullProfile, rfpRow) : null;

    const trimmedFeedback = (feedback ?? "").trim();
    const isRefinement = trimmedFeedback.length > 0 && Boolean(currentPlan);

    const systemPrompt = isRefinement ? REFINE_PROMPT : PROMPT;
    const userInput = isRefinement
      ? `RFP context:\n${JSON.stringify(rfpContext, null, 2).slice(0, 16000)}\n\nCompany Profile:\n${profileContext ? JSON.stringify(profileContext, null, 2).slice(0, 8000) : "No profile"}${eligibility}\n\nCurrent draft plan:\n---\n${currentPlan}\n---\n\nUser feedback:\n${trimmedFeedback}\n\nProduce the full revised plan:`
      : `RFP (full context):\n${JSON.stringify(rfpContext, null, 2).slice(0, 16000)}\n\nCompany Profile:\n${profileContext ? JSON.stringify(profileContext, null, 2).slice(0, 8000) : "No user profile provided."}${eligibility}${
          matchSummary
            ? `\n\nDeterministic Match Breakdown:\n${JSON.stringify(
                {
                  score: matchSummary.score,
                  winProbability: matchSummary.winProbability,
                  tier: matchSummary.tier,
                  primeEligible: matchSummary.primeEligible,
                  subEligible: matchSummary.subEligible,
                  subScore: matchSummary.subTrack.score,
                  gateFailures: matchSummary.gateFailures,
                  incumbent: matchSummary.incumbent,
                  breakdown: matchSummary.breakdown,
                },
                null,
                2,
              )}`
            : ""
        }`;

    const result = await chatCompletion(
      [
        { role: "system", content: `${systemPrompt}\n\n${promptFacts()}` },
        { role: "user", content: userInput },
      ],
      { temperature: 0.3, maxTokens: 4096 },
    );

    const plan = result.content?.trim() ?? "";
    if (!plan) {
      return NextResponse.json(
        { error: "Model returned an empty plan of execution. Your previous draft was preserved." },
        { status: 502 },
      );
    }

    let savedId: string | null = null;
    let generatedAt: string | null = null;
    if (resolvedRfpId) {
      const saved = await saveGeneratedDocument(
        auth.userId,
        resolvedRfpId,
        "plan_of_execution",
        plan,
      );
      savedId = saved.id;
      generatedAt = saved.generatedAt.toISOString();
    }

    void recordEvent(
      auth.username,
      isRefinement ? "poe_regenerated" : "poe_generated",
      resolvedRfpId ? { rfpId: resolvedRfpId } : {},
    );

    return NextResponse.json({ plan, id: savedId, generatedAt });
  } catch (err) {
    console.error("[generate-plan-of-execution] Error:", err);
    recordError(auth.username, {
      source: "api/generate-plan-of-execution",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Failed to generate plan of execution",
      },
      { status: 500 },
    );
  }
}
