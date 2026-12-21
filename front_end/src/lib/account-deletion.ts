// Account deletion: removes the user's rows from Postgres and their files
// from S3.
//
// Postgres goes first and is authoritative. Every user-owned table cascades
// from users.id, so one delete removes the lot. S3 cleanup follows as best
// effort: an object that fails to delete is logged and counted, but the
// account is already gone and the request still succeeds.

import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { contracts, type User } from "@/db/schema";
import { deleteUser } from "@/db/queries/users";
import { deleteObject } from "./s3";
import { getUserData } from "./user-data";
import { unregisterEmail } from "./email-index";

export async function deleteAccount(user: User): Promise<{ s3Failures: number }> {
  const keys = new Set<string>();

  const contractRows = await db
    .select({ s3Key: contracts.s3Key })
    .from(contracts)
    .where(eq(contracts.userId, user.id));
  for (const c of contractRows) if (c.s3Key) keys.add(c.s3Key);

  // Legacy per-user JSON (pre-Postgres) and the documents it points at.
  let hasLegacyJson = false;
  try {
    const legacy = await getUserData(user.username);
    if (legacy) {
      hasLegacyJson = true;
      for (const doc of legacy.profile?.uploaded_documents ?? []) {
        if (doc.document_s3_key) keys.add(doc.document_s3_key);
      }
    }
  } catch (err) {
    console.warn("[account-deletion] legacy user data lookup failed:", err);
  }

  await deleteUser(user.id);

  let s3Failures = 0;
  for (const key of keys) {
    if (!(await deleteObject(key))) s3Failures++;
  }
  if (hasLegacyJson) {
    if (!(await deleteObject(`users/${encodeURIComponent(user.username)}.json`))) s3Failures++;
    try {
      await unregisterEmail(user.email);
    } catch (err) {
      console.warn("[account-deletion] email index cleanup failed:", err);
      s3Failures++;
    }
  }
  return { s3Failures };
}
