// Account deletion: removes the user's files from S3 and their rows from
// Postgres.
//
// Order matters:
//
//   1. Purge the files first, every stored version of them (the bucket is
//      versioned). If S3 cannot confirm they are gone, stop: the account
//      stays, and the user can retry. This also keeps the username from
//      being released while the legacy per-user JSON still exists, since
//      legacy routes read that file by username and a new signup with the
//      same name would inherit it.
//   2. Delete the users row. Every user-owned table cascades from users.id.
//   3. Sweep the upload prefix once more, best effort, for a file an
//      in-flight upload wrote between steps 1 and 2. (The upload handler
//      also removes its own file when it finds the account gone.)

import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { contracts, type User } from "@/db/schema";
import { deleteUser } from "@/db/queries/users";
import { getObjectJSONStrict, purgeObjectVersions } from "./s3";
import { getUserUploadPrefix, userDataKey, type UserData } from "./user-data";
import { unregisterEmail } from "./email-index";

/** The user's files could not be removed, so the account was left intact. */
export class AccountFilesError extends Error {
  constructor(cause: unknown) {
    super("Could not delete the account's stored files");
    this.name = "AccountFilesError";
    this.cause = cause;
  }
}

async function purgeFiles(user: User): Promise<void> {
  // v2 uploads: uploads/{user_id}/{contract_id}/{filename}. Sweeping the
  // prefix also catches uploads whose contract row has no key recorded yet.
  await purgeObjectVersions({ prefix: `uploads/${user.id}/` });

  // Any recorded key outside that prefix.
  const rows = await db
    .select({ s3Key: contracts.s3Key })
    .from(contracts)
    .where(eq(contracts.userId, user.id));
  const strayKeys = new Set<string>();
  for (const r of rows) {
    if (r.s3Key && !r.s3Key.startsWith(`uploads/${user.id}/`)) strayKeys.add(r.s3Key);
  }

  // Legacy per-user JSON (pre-Postgres), the documents it points at, and
  // its upload prefix.
  const legacyKey = userDataKey(user.username);
  const legacy = await getObjectJSONStrict<UserData>(legacyKey);
  if (legacy) {
    for (const doc of legacy.profile?.uploaded_documents ?? []) {
      if (doc.document_s3_key) strayKeys.add(doc.document_s3_key);
    }
    await purgeObjectVersions({ prefix: `${getUserUploadPrefix(legacy, user.username)}/` });
  }
  for (const key of strayKeys) await purgeObjectVersions({ key });

  // Last, so a failure above leaves the JSON (and its pointers) for a retry.
  await purgeObjectVersions({ key: legacyKey });
  if (legacy) await unregisterEmail(user.email);
}

export async function deleteAccount(user: User): Promise<void> {
  try {
    await purgeFiles(user);
  } catch (err) {
    throw new AccountFilesError(err);
  }

  await deleteUser(user.id);

  try {
    await purgeObjectVersions({ prefix: `uploads/${user.id}/` });
  } catch (err) {
    console.error(`[account-deletion] post-delete sweep failed for user ${user.id}:`, err);
  }
}
