import { NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/lib/auth";
import { getGeneratedPoe } from "@/lib/rfp-status";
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

  const pgDoc = await getLatestGeneratedDocument(
    user.userId,
    rfpId,
    "plan_of_execution",
  );
  if (pgDoc) {
    return NextResponse.json({
      plan_of_execution: pgDoc.content,
      id: pgDoc.id,
      generatedAt: pgDoc.generatedAt,
    });
  }

  // Legacy S3 fallback (non-fatal if S3 is unavailable locally)
  const legacyContent = await getGeneratedPoe(user.username, rfpId).catch(
    () => null,
  );
  return NextResponse.json({
    plan_of_execution: legacyContent,
    id: null,
    generatedAt: null,
  });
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

  await deleteGeneratedDocuments(user.userId, rfpId, "plan_of_execution");
  return NextResponse.json({ ok: true });
}
