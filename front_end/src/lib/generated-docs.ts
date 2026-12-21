import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db/client";
import { contracts, generatedDocuments } from "@/db/schema";

export type GeneratedDocKind = "proposal" | "plan_of_execution";

const MAX_GENERATED_DOC_CHARS = 100_000;
const STYLE_REFERENCE_DOC_TYPES = [
  "proposal",
  "executed_contract",
  "capability_statement",
] as const;

export async function saveGeneratedDocument(
  userId: string,
  rfpId: string,
  kind: GeneratedDocKind,
  content: string,
): Promise<{ id: string; generatedAt: Date }> {
  const bounded = content.slice(0, MAX_GENERATED_DOC_CHARS);
  return db.transaction(async (tx) => {
    await tx
      .delete(generatedDocuments)
      .where(
        and(
          eq(generatedDocuments.userId, userId),
          eq(generatedDocuments.rfpId, rfpId),
          eq(generatedDocuments.kind, kind),
        ),
      );
    const [row] = await tx
      .insert(generatedDocuments)
      .values({ userId, rfpId, kind, content: bounded })
      .returning({
        id: generatedDocuments.id,
        generatedAt: generatedDocuments.generatedAt,
      });
    return row;
  });
}

export async function getLatestGeneratedDocument(
  userId: string,
  rfpId: string,
  kind: GeneratedDocKind,
): Promise<{ id: string; content: string; generatedAt: string } | null> {
  const [row] = await db
    .select({
      id: generatedDocuments.id,
      content: generatedDocuments.content,
      generatedAt: generatedDocuments.generatedAt,
    })
    .from(generatedDocuments)
    .where(
      and(
        eq(generatedDocuments.userId, userId),
        eq(generatedDocuments.rfpId, rfpId),
        eq(generatedDocuments.kind, kind),
      ),
    )
    .orderBy(desc(generatedDocuments.generatedAt))
    .limit(1);

  if (!row) return null;
  return {
    id: row.id,
    content: row.content,
    generatedAt: row.generatedAt.toISOString(),
  };
}

export async function deleteGeneratedDocuments(
  userId: string,
  rfpId: string,
  kind: GeneratedDocKind,
): Promise<void> {
  await db
    .delete(generatedDocuments)
    .where(
      and(
        eq(generatedDocuments.userId, userId),
        eq(generatedDocuments.rfpId, rfpId),
        eq(generatedDocuments.kind, kind),
      ),
    );
}

/**
 * Load the authenticated user's own uploaded past proposals / capability
 * statements from Postgres for style-matched proposal generation.
 * Never fetches arbitrary URLs (eliminates SSRF).
 */
export async function loadUserStyleReferences(
  userId: string,
  maxTotalChars = 36_000,
): Promise<{ text: string; filenames: string[] }> {
  const rows = await db
    .select({
      originalFilename: contracts.originalFilename,
      documentType: contracts.documentType,
      extractedText: contracts.extractedText,
    })
    .from(contracts)
    .where(
      and(
        eq(contracts.userId, userId),
        inArray(contracts.documentType, [...STYLE_REFERENCE_DOC_TYPES]),
      ),
    )
    .orderBy(desc(contracts.createdAt))
    .limit(6);

  const usable = rows.filter(
    (r) => r.extractedText && r.extractedText.trim().length > 100,
  );

  if (usable.length === 0) return { text: "", filenames: [] };

  let totalChars = 0;
  const parts: string[] = [];
  const filenames: string[] = [];

  for (const row of usable) {
    const raw = (row.extractedText ?? "").trim();
    if (!raw) continue;
    const remaining = maxTotalChars - totalChars;
    if (remaining < 500) break;
    const slice = raw.length > remaining ? `${raw.slice(0, remaining)}\n[... truncated ...]` : raw;
    parts.push(`--- Past Document: ${row.originalFilename} (${row.documentType}) ---\n${slice}`);
    filenames.push(row.originalFilename);
    totalChars += slice.length;
  }

  return { text: parts.join("\n\n"), filenames };
}
