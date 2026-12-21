// Single-use emailed tokens for existing users: password reset links and
// email-change confirmations. See `accountTokens` in schema.ts.

import { createHash, randomBytes } from "crypto";
import { and, eq, lt } from "drizzle-orm";
import { db } from "../client";
import { accountTokens, type AccountToken } from "../schema";

export type AccountTokenPurpose = "password_reset" | "email_change";

export function hashAccountToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Issue a token and return the raw value to email. Any earlier token of the
 * same purpose for this user is dropped, so only the newest link works.
 */
export async function createAccountToken(input: {
  userId: string;
  purpose: AccountTokenPurpose;
  ttlMs: number;
  newEmail?: string;
}): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await db.transaction(async (tx) => {
    await tx
      .delete(accountTokens)
      .where(
        and(eq(accountTokens.userId, input.userId), eq(accountTokens.purpose, input.purpose)),
      );
    await tx.insert(accountTokens).values({
      userId: input.userId,
      purpose: input.purpose,
      tokenHash: hashAccountToken(token),
      newEmail: input.newEmail?.toLowerCase() ?? null,
      expiresAt: new Date(Date.now() + input.ttlMs),
    });
  });
  return token;
}

/**
 * Redeem a token: deletes it and returns the row, or null if it is unknown,
 * for a different purpose, or expired. The delete is what makes it
 * single-use, including under concurrent requests.
 */
export async function consumeAccountToken(
  token: string,
  purpose: AccountTokenPurpose,
): Promise<AccountToken | null> {
  if (!token) return null;
  const [row] = await db
    .delete(accountTokens)
    .where(
      and(
        eq(accountTokens.tokenHash, hashAccountToken(token)),
        eq(accountTokens.purpose, purpose),
      ),
    )
    .returning();
  if (!row) return null;
  if (row.expiresAt.getTime() < Date.now()) return null;
  // Opportunistic cleanup of other expired rows; failures are harmless.
  void db
    .delete(accountTokens)
    .where(lt(accountTokens.expiresAt, new Date()))
    .catch(() => {});
  return row;
}

/**
 * Drop every outstanding token for a user. Called whenever the account's
 * credentials change (password reset or change, email change), so a link
 * issued before the change cannot be used after it: a reset link sitting in
 * the old inbox, or an email-change link requested before a reset.
 */
export async function deleteAccountTokens(userId: string): Promise<void> {
  await db.delete(accountTokens).where(eq(accountTokens.userId, userId));
}
