import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { chatCompletion } from "@/lib/llm";
import { promptFacts } from "@/lib/prompt-facts";
import { getAuthenticatedUser } from "@/lib/auth";
import { recordEvent, recordError } from "@/lib/event-log";
import { db } from "@/db/client";
import { rfpCache } from "@/db/schema";
import { getFullProfile } from "@/db/queries/profile";
import {
  loadUserStyleReferences,
  saveGeneratedDocument,
} from "@/lib/generated-docs";
import { eligibilityForPrompt, profileForPrompt, rfpForPrompt } from "@/lib/prompt-context";

export const runtime = "nodejs";
export const maxDuration = 60;

const PROMPT_WITHOUT_STYLE = `You are an expert government contracting consultant helping a vendor write a tailored, submission-ready proposal draft in response to an RFP (Request for Proposal).

You will be given:
1) Complete RFP information: title, agency, description, deliverables, requirements, deadline, estimated value, location, NAICS codes, certifications/licenses required, and evaluation criteria
2) The user's verified company profile: company name, year founded, employee band, specialties, capabilities, licenses, certifications, NAICS codes, work areas, and agency relationships

Your task: Write a clear, persuasive proposal draft tailored to this exact RFP. Structure it in Markdown as:

## 1. Executive Summary
Brief overview of your company, why you are the right partner for this agency, and your headline value proposition (2–3 concise paragraphs).

## 2. Understanding of Scope & Requirements
Demonstrate deep understanding of the agency's objectives, concrete deliverables, compliance requirements, and timeline constraints from the RFP.

## 3. Technical Approach & Methodology
How you will execute the work: phased plan, quality assurance, communication cadence, and risk controls tied directly to the RFP deliverables.

## 4. Relevant Qualifications & Past Performance
Highlight aligned capabilities, licenses, certifications, geographic coverage, and relevant agency relationships from the profile. Mark any placeholders like [Insert Project Reference] where the user should drop in a specific client name or metric rather than inventing fake projects.

## 5. Compliance & Differentiators
Summarize how your company satisfies mandatory requirements (licenses, certifications, set-asides, location) and why the agency should select you.

Rules:
- Write in first person plural ("We...", "our team", "our company"). Never refer to the vendor as "the company" or "the contractor".
- Never fabricate past projects, dollar figures, or certifications that are not in the profile — use bracketed placeholders like [Insert 2 relevant municipal references] when specific details are needed.
- Aim for ~900–1300 words. Use clear headings, scannable bullets, and crisp prose.`;

const PROMPT_WITH_STYLE = `${PROMPT_WITHOUT_STYLE}

CRITICAL STYLE INSTRUCTIONS:
You are also provided excerpts from the user's own past proposals / capability statements below. Closely match their authentic voice, tone, vocabulary, formality level, and formatting conventions while adapting all substance to the new RFP. Never copy client-specific details from an old proposal into this one.`;

const REFINE_PROMPT = `You are an expert government contracting consultant. The user has received a draft proposal and provided revision feedback. Produce the complete revised proposal in Markdown incorporating their feedback while preserving structure, truthfulness (no fabricated credentials), and first-person plural voice ("We"/"our").`;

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
      currentProposal,
      feedback,
      usePastDocuments = true,
    }: {
      rfpId?: string;
      rfp?: Record<string, unknown>;
      profile?: Record<string, unknown> | null;
      currentProposal?: string;
      feedback?: string;
      usePastDocuments?: boolean;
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

    let styleText = "";
    let styleFilenames: string[] = [];
    if (usePastDocuments && !currentProposal) {
      const refs = await loadUserStyleReferences(auth.userId);
      styleText = refs.text;
      styleFilenames = refs.filenames;
    }

    const trimmedFeedback = (feedback ?? "").trim();
    const isRefinement = trimmedFeedback.length > 0 && Boolean(currentProposal);

    const systemPrompt = isRefinement
      ? REFINE_PROMPT
      : styleText.length > 0
        ? PROMPT_WITH_STYLE
        : PROMPT_WITHOUT_STYLE;

    const userInput = isRefinement
      ? `RFP context:\n${JSON.stringify(rfpContext, null, 2).slice(0, 18000)}\n\nCompany Profile:\n${profileContext ? JSON.stringify(profileContext, null, 2).slice(0, 8000) : "No profile"}${eligibility}\n\nCurrent draft proposal:\n---\n${currentProposal}\n---\n\nUser feedback:\n${trimmedFeedback}\n\nProduce the full revised proposal:`
      : `RFP (full context):\n${JSON.stringify(rfpContext, null, 2).slice(0, 18000)}\n\nCompany Profile:\n${profileContext ? JSON.stringify(profileContext, null, 2).slice(0, 8000) : "No company profile provided."}${eligibility}${
          styleText.length > 0
            ? `\n\nSTYLE REFERENCE — Past Company Documents (mimic voice & formatting, never copy old client names):\n${styleText}`
            : ""
        }`;

    const result = await chatCompletion(
      [
        { role: "system", content: `${systemPrompt}\n\n${promptFacts()}` },
        { role: "user", content: userInput },
      ],
      { temperature: 0.4, maxTokens: 4096 },
    );

    const proposal = result.content?.trim() ?? "";
    if (!proposal) {
      return NextResponse.json(
        { error: "Model returned an empty proposal draft. Your previous draft was preserved." },
        { status: 502 },
      );
    }

    let savedId: string | null = null;
    let generatedAt: string | null = null;
    if (resolvedRfpId) {
      const saved = await saveGeneratedDocument(
        auth.userId,
        resolvedRfpId,
        "proposal",
        proposal,
      );
      savedId = saved.id;
      generatedAt = saved.generatedAt.toISOString();
    }

    void recordEvent(
      auth.username,
      isRefinement ? "proposal_regenerated" : "proposal_generated",
      {
        ...(resolvedRfpId ? { rfpId: resolvedRfpId } : {}),
        usedStyleReference: styleFilenames.length > 0,
        styleDocCount: styleFilenames.length,
      },
    );

    return NextResponse.json({
      proposal,
      id: savedId,
      generatedAt,
      usedStyleReference: styleFilenames.length > 0,
      styleFilenames,
    });
  } catch (err) {
    console.error("[generate-proposal] Error:", err);
    recordError(auth.username, {
      source: "api/generate-proposal",
      code: err instanceof Error ? err.name : "UNKNOWN",
      message: err instanceof Error ? err.message : String(err),
      statusCode: 500,
    });
    return NextResponse.json(
      {
        error:
          err instanceof Error ? err.message : "Failed to generate proposal",
      },
      { status: 500 },
    );
  }
}
