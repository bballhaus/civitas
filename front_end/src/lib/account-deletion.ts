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
// every step is safe to repeat. Steps 2 and 3 run under an exclusive claim
// on the account (see finishDeletion).

import { and, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db/client";
import { users, type User } from "@/db/schema";
import {
  getUserIdsPendingDeletion,
  markDeletionRequested,
  noteDeletionAttemptFailed,
} from "@/db/queries/users";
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

/**
 * Steps 2 to 4, under an exclusive claim on the account.
 *
 * The request that asked for the deletion and the hourly retry can both
 * reach the same account. Without a claim, one could delete the row (which
 * releases the username) while the other is still queued with a stale copy,
 * and that stale worker would later purge the username-keyed legacy JSON of
 * whoever registered the name next.
 *
 * So the whole cleanup runs inside one transaction that holds a row lock
 * (FOR UPDATE SKIP LOCKED) on the users row:
 *   - a second worker cannot get the lock and skips the account ("busy");
 *   - a worker holding a stale copy finds no pending row and does nothing
 *     ("gone"), because the row is re-read under the lock and only that
 *     fresh copy is used;
 *   - the row, and with it the username, cannot be released until this
 *     worker has finished every username-keyed purge.
 */
async function finishDeletion(userId: string): Promise<"done" | "busy" | "gone"> {
  const outcome = await db.transaction(async (tx) => {
    const [exists] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), isNotNull(users.deletionRequestedAt)))
      .limit(1);
    if (!exists) return "gone" as const;

    const [claimed] = await tx
      .select()
      .from(users)
      .where(and(eq(users.id, userId), isNotNull(users.deletionRequestedAt)))
      .limit(1)
      .for("update", { skipLocked: true });
    // The row exists but could not be locked: another worker has it.
    if (!claimed) return "busy" as const;

    try {
      await purgeFiles(claimed);
    } catch (err) {
      throw new AccountFilesError(err);
    }
    await tx.delete(users).where(eq(users.id, claimed.id));
    return "done" as const;
  });

  if (outcome === "done") {
    // Keyed by the immutable user id, so it is safe outside the claim.
    try {
      await purgeObjectVersions({ prefix: `uploads/${userId}/` });
    } catch (err) {
      console.error(`[account-deletion] post-delete sweep failed for user ${userId}:`, err);
    }
  }
  return outcome;
}

/**
 * Delete an account. Always closes it; throws AccountFilesError if the
 * stored files could not be removed yet, in which case the deletion is
 * pending and will be retried.
 */
export async function deleteAccount(user: User): Promise<void> {
  await markDeletionRequested(user.id);
  await deleteAccountTokens(user.id);
  if ((await finishDeletion(user.id)) === "busy") {
    throw new AccountFilesError(new Error("cleanup is already running in another worker"));
  }
}

// Retry limits. The retry shares an invocation with the daily roundup (the
// only scheduled hook the app has), so it must stay small and bounded.
const RETRY_MAX_ACCOUNTS = 5;
const RETRY_BUDGET_MS = 20_000;

/**
 * Finish deletions that could not complete when they were requested.
 * Never throws. Handles at most RETRY_MAX_ACCOUNTS, least recently attempted
 * first, and starts no new account once RETRY_BUDGET_MS has passed; the
 * rest wait for the next run. A failed account moves to the back of the
 * queue, so persistent failures cannot starve the others.
 */
export async function retryPendingDeletions(): Promise<{
  finished: number;
  failed: number;
  skipped: number;
}> {
  const started = Date.now();
  let finished = 0;
  let failed = 0;
  let skipped = 0;
  const pendingIds = await getUserIdsPendingDeletion(RETRY_MAX_ACCOUNTS);
  for (const userId of pendingIds) {
    if (Date.now() - started > RETRY_BUDGET_MS) {
      skipped++;
      continue;
    }
    try {
      const outcome = await finishDeletion(userId);
      if (outcome === "done") finished++;
      else if (outcome === "busy") skipped++;
    } catch (err) {
      failed++;
      const cause = err instanceof AccountFilesError ? err.cause : err;
      console.error(`[account-deletion] retry failed for user ${userId}:`, cause);
      // Back of the queue, so the next run starts with accounts that have
      // waited longest since their last attempt.
      await noteDeletionAttemptFailed(userId).catch(() => {});
    }
  }
  return { finished, failed, skipped };
}
