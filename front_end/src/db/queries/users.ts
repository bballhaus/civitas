// User CRUD — the foundation everything else FK's to.
//
// Auth still uses bcrypt + JWT (jose); only the storage layer changes vs. the
// old S3 user-json approach. Password hashing happens in the auth library;
// this file only persists the already-hashed value.

import { and, asc, eq, isNotNull, sql } from "drizzle-orm";
import { db } from "../client";
import { users, profiles, type User } from "../schema";

export interface CreateUserInput {
  username: string;
  email: string;
  passwordHash: string;
}

/**
 * Create a user and an empty profile in a single transaction.
 *
 * Profile is created up front so every user has a row to update — no
 * "does the profile exist yet?" branching elsewhere in the codebase.
 */
export async function createUser(input: CreateUserInput): Promise<User> {
  return await db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        username: input.username,
        email: input.email.toLowerCase(),
        passwordHash: input.passwordHash,
      })
      .returning();

    await tx.insert(profiles).values({ userId: user.id });

    return user;
  });
}

export async function getUserById(id: string): Promise<User | null> {
  const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return user ?? null;
}

export async function getUserByUsername(username: string): Promise<User | null> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.username, username))
    .limit(1);
  return user ?? null;
}

export async function getUserByEmail(email: string): Promise<User | null> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, email.toLowerCase()))
    .limit(1);
  return user ?? null;
}

export async function updatePasswordHash(
  userId: string,
  passwordHash: string,
): Promise<void> {
  await db
    .update(users)
    .set({ passwordHash, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

export async function setEmailVerified(userId: string): Promise<void> {
  await db
    .update(users)
    .set({ emailVerified: true, updatedAt: new Date() })
    .where(eq(users.id, userId));
}

/**
 * The user's current session version, or null when the account no longer
 * exists. Session JWTs issued under an older version are rejected.
 */
export async function getSessionVersion(userId: string): Promise<number | null> {
  const [row] = await db
    .select({
      sessionVersion: users.sessionVersion,
      deletionRequestedAt: users.deletionRequestedAt,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  // An account that is being deleted has no valid sessions.
  if (!row || row.deletionRequestedAt) return null;
  return row.sessionVersion;
}

/**
 * Close the account ahead of deletion: stamps deletion_requested_at (kept
 * if already set) and invalidates every session.
 */
export async function markDeletionRequested(userId: string): Promise<void> {
  await db
    .update(users)
    .set({
      deletionRequestedAt: sql`coalesce(${users.deletionRequestedAt}, now())`,
      sessionVersion: sql`${users.sessionVersion} + 1`,
      updatedAt: new Date(),
    })
    .where(eq(users.id, userId));
}

/**
 * Ids of accounts closed by their owner whose cleanup has not finished,
 * least recently attempted first. Ids only: cleanup re-reads each row under
 * a lock, so nothing acts on a copy that may be stale by the time it is
 * processed.
 *
 * The order is users.updated_at, which markDeletionRequested sets when the
 * account is closed and noteDeletionAttemptFailed moves forward after each
 * failed attempt. A failing account therefore goes to the back of the
 * queue, and accounts that keep failing cannot hold the batch's slots and
 * starve newer requests.
 */
export async function getUserIdsPendingDeletion(limit: number): Promise<string[]> {
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(isNotNull(users.deletionRequestedAt))
    .orderBy(asc(users.updatedAt), asc(users.id))
    .limit(limit);
  return rows.map((r) => r.id);
}

/** Send a pending deletion to the back of the retry queue. */
export async function noteDeletionAttemptFailed(userId: string): Promise<void> {
  await db
    .update(users)
    .set({ updatedAt: new Date() })
    .where(and(eq(users.id, userId), isNotNull(users.deletionRequestedAt)));
}

/** Invalidate every session the user has. Returns the new version. */
export async function bumpSessionVersion(userId: string): Promise<number> {
  const [row] = await db
    .update(users)
    .set({ sessionVersion: sql`${users.sessionVersion} + 1`, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning({ sessionVersion: users.sessionVersion });
  return row.sessionVersion;
}

export async function updateEmail(userId: string, email: string): Promise<void> {
  await db
    .update(users)
    .set({ email: email.toLowerCase(), emailVerified: true, updatedAt: new Date() })
    .where(eq(users.id, userId));
}
