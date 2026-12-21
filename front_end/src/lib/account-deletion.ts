// Account deletion: closes the account, removes the user's files from S3,
// then removes their rows from Postgres.
//
//   1. Close the account: stamp users.deletion_requested_at and end every
//      session. From here the user cannot sign in, and nothing they could
//      still see depends on files that are about to disappear.
//   2. Purge the files, every stored version of them (the bucket is
//      versioned). Purges are irreversible and can partly succeed, which is
//      why the account is closed first rather than handed back on failure.
//   3. Delete the users row. Every user-owned table cascades from users.id.
//      Until this happens the username and email stay reserved, so a new
//      signup can never inherit the legacy per-user JSON that legacy routes
//      read by username.
//   4. Sweep the upload prefix once more, best effort, for a file an
//      in-flight upload wrote between steps 2 and 3. (The upload handler
//      also removes its own file when it finds the account gone.)
//
// If step 2 fails, the account stays closed and pending.
// retryPendingDeletions() (run from the hourly cron) picks it up again;
// every step is safe to repeat.

import type { User } from "@/db/schema";
import { deleteUser, getUsersPendingDeletion, markDeletionRequested } from "@/db/queries/users";
import { deleteAccountTokens } from "@/db/queries/account-tokens";
import { getObjectJSONStrict, purgeObjectVersions } from "./s3";
import { getUserUploadPrefix, userDataKey, type UserData } from "./user-data";
import { unregisterEmail } from "./email-index";

/** The user's files could not be removed yet; the deletion is still pending. */
export class AccountFilesError extends Error {
  constructor(cause: unknown) {
    super("Could not delete the account's stored files");
    this.name = "AccountFilesError";
    this.cause = cause;
  }
}

async function purgeFiles(user: User): Promise<void> {
  // Only ever purge inside prefixes that belong to this account. Recorded
  // keys (contracts.s3_key, the legacy JSON's document_s3_key) are not
  // trusted as purge targets: legacy contract updates accept client-supplied
  // metadata, so a key could point at another account's file or at shared
  // data. Everything an account legitimately owns lives under its prefixes.

  // v2 uploads: uploads/{user_id}/{contract_id}/{filename}. Also covers
  // uploads whose contract row has no key recorded yet.
  await purgeObjectVersions({ prefix: `uploads/${user.id}/` });

  // Legacy (pre-Postgres) uploads: uploads/{legacy_user_id}/ for accounts
  // migrated from Django, otherwise uploads/{username}/.
  const legacyKey = userDataKey(user.username);
  const legacy = await getObjectJSONStrict<UserData>(legacyKey);
  if (legacy) {
    const legacyId = legacy.legacy_user_id;
    if (legacyId !== undefined && !(Number.isInteger(legacyId) && legacyId > 0)) {
      throw new Error("legacy_user_id is not a positive integer; refusing to purge by it");
    }
    await purgeObjectVersions({ prefix: `${getUserUploadPrefix(legacy, user.username)}/` });
  }

  // Last, so a failure above leaves the JSON in place for the retry.
  await purgeObjectVersions({ key: legacyKey });
  if (legacy) await unregisterEmail(user.email);
}

/** Steps 2 to 4. Safe to repeat for an account that is already closed. */
async function finishDeletion(user: User): Promise<void> {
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

/**
 * Delete an account. Always closes it; throws AccountFilesError if the
 * stored files could not be removed yet, in which case the deletion is
 * pending and will be retried.
 */
export async function deleteAccount(user: User): Promise<void> {
  await markDeletionRequested(user.id);
  await deleteAccountTokens(user.id);
  await finishDeletion(user);
}

/**
 * Finish deletions that could not complete when they were requested.
 * Never throws; returns how many finished and how many are still pending.
 */
export async function retryPendingDeletions(): Promise<{ finished: number; pending: number }> {
  let finished = 0;
  let pending = 0;
  for (const user of await getUsersPendingDeletion()) {
    try {
      await finishDeletion(user);
      finished++;
    } catch (err) {
      pending++;
      const cause = err instanceof AccountFilesError ? err.cause : err;
      console.error(`[account-deletion] retry failed for user ${user.id}:`, cause);
    }
  }
  return { finished, pending };
}
