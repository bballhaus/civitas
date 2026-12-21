import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { getGeneratedProposal } from "@/lib/rfp-status";
import {
  deleteGeneratedDocuments,
  getLatestGeneratedDocument,
} from "@/lib/generated-docs";

export async function GET(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const rfpId = searchParams.get("rfp_id");

  if (!rfpId) {
    return NextResponse.json({ error: "rfp_id is required" }, { status: 400 });
  }

  const pgDoc = await getLatestGeneratedDocument(user.userId, rfpId, "proposal");
  if (pgDoc) {
    return NextResponse.json({
      proposal: pgDoc.content,
      id: pgDoc.id,
      generatedAt: pgDoc.generatedAt,
    });
  }

  // Legacy S3 fallback (non-fatal if S3 is unavailable locally)
  const legacyContent = await getGeneratedProposal(user.username, rfpId).catch(
    () => null,
  );
  return NextResponse.json({ proposal: legacyContent, id: null, generatedAt: null });
}

export async function DELETE(request: Request) {
  const user = await getAuthenticatedUser(request);
  if (!user) {
    return NextResponse.json({ error: "Authentication required" }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const rfpId = searchParams.get("rfp_id");

  if (!rfpId) {
    return NextResponse.json({ error: "rfp_id is required" }, { status: 400 });
  }

  await deleteGeneratedDocuments(user.userId, rfpId, "proposal");
  return NextResponse.json({ ok: true });
}
