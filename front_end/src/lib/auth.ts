/**
 * Authentication: JWT signing/verification + password hashing.
 * Replaces Django auth, token_storage.py, and validators.py.
 */
import { SignJWT, jwtVerify, type JWTPayload } from "jose";
import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { createHash, pbkdf2 as pbkdf2Callback } from "crypto";
import { promisify } from "util";
import { config } from "./config";
import { getSessionVersion } from "@/db/queries/users";

const pbkdf2Async = promisify(pbkdf2Callback);

function getJwtSecret(): Uint8Array {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32 || secret === "CHANGE_ME_IN_PRODUCTION") {
    throw new Error(
      "JWT_SECRET must be 32+ random characters. Generate with: openssl rand -base64 32"
    );
  }
  return new TextEncoder().encode(secret);
}

const JWT_EXPIRY_DAYS = config.auth.jwtExpiryDays;
const JWT_EXPIRY_HOURS = JWT_EXPIRY_DAYS * 24;
export const AUTH_COOKIE_NAME = "civitas_session";

// ── JWT ──

export interface AuthPayload extends JWTPayload {
  sub: string; // user_id (UUID); standard JWT subject claim
  username: string;
  /** users.session_version at issue time. Absent on older tokens (= 0). */
  sv?: number;
  /** Set only on non-session tokens (unsubscribe links). Never a session. */
  purpose?: string;
}

export async function signJwt(
  userId: string,
  username: string,
  sessionVersion = 0,
): Promise<string> {
  return new SignJWT({ username, sv: sessionVersion } as AuthPayload)
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .setExpirationTime(`${JWT_EXPIRY_HOURS}h`)
    .sign(getJwtSecret());
}

// ── Cookie helpers ──

const isProduction = process.env.NODE_ENV === "production";

export function setAuthCookie(response: NextResponse, token: string): void {
  response.cookies.set(AUTH_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProduction,
    sameSite: "strict",
    path: "/",
    maxAge: JWT_EXPIRY_HOURS * 60 * 60,
  });
}

export function clearAuthCookie(response: NextResponse): void {
  response.cookies.set(AUTH_COOKIE_NAME, "", {
    httpOnly: true,
    secure: isProduction,
    sameSite: "strict",
    path: "/",
    maxAge: 0,
  });
}

export async function verifyJwt(token: string): Promise<AuthPayload | null> {
  try {
    const { payload } = await jwtVerify(token, getJwtSecret());
    return payload as AuthPayload;
  } catch {
    return null;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Unsubscribe tokens ──
//
// Signed links in the daily roundup email. They carry a `purpose` claim and
// no username, so getAuthenticatedUser never accepts one as a session. They
// do not expire: an unsubscribe link in an old email should still work.

const UNSUBSCRIBE_PURPOSE = "roundup_unsubscribe";

export async function signUnsubscribeToken(userId: string): Promise<string> {
  return new SignJWT({ purpose: UNSUBSCRIBE_PURPOSE })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(userId)
    .setIssuedAt()
    .sign(getJwtSecret());
}

/** Returns the user id the token unsubscribes, or null if it is not valid. */
export async function verifyUnsubscribeToken(token: string): Promise<string | null> {
  const payload = await verifyJwt(token);
  if (!payload?.sub || payload.purpose !== UNSUBSCRIBE_PURPOSE) return null;
  return UUID_RE.test(payload.sub) ? payload.sub : null;
}

/**
 * Origin to put in emailed links. Prefers CIVITAS_APP_ORIGIN so a forged
 * Host header cannot point a reset or confirmation link at another site;
 * falls back to the request's own origin for local development.
 */
export function appOrigin(request: Request): string {
  const configured = process.env.CIVITAS_APP_ORIGIN?.replace(/\/+$/, "");
  if (configured) return configured;
  return new URL(request.url).origin;
}

export interface AuthenticatedUser {
  userId: string;
  username: string;
}

/**
 * Extract and verify the JWT from the HttpOnly cookie or Bearer header.
 * Checks cookie first (primary), then falls back to Bearer header (API compatibility).
 *
 * Returns both userId (the stable Postgres UUID) and username (for display
 * and legacy S3-backed routes that still key on username). New code should
 * prefer userId.
 */
export async function getAuthenticatedUser(
  request: Request,
): Promise<AuthenticatedUser | null> {
  const extract = async (payload: AuthPayload | null): Promise<AuthenticatedUser | null> => {
    if (!payload?.sub || !payload.username || payload.purpose) return null;
    if (!UUID_RE.test(payload.sub)) return null;
    // One primary-key lookup per request. It is what lets a password change,
    // "sign out of all devices" or account deletion end sessions that are
    // otherwise valid until the JWT expires.
    const current = await getSessionVersion(payload.sub);
    if (current === null || (payload.sv ?? 0) !== current) return null;
    return { userId: payload.sub, username: payload.username };
  };

  // 1. Check HttpOnly cookie (primary auth method)
  const cookieHeader = request.headers.get("cookie") || "";
  const cookieMatch = cookieHeader.match(
    new RegExp(`(?:^|;\\s*)${AUTH_COOKIE_NAME}=([^;]+)`),
  );
  if (cookieMatch) {
    const user = await extract(await verifyJwt(cookieMatch[1]));
    if (user) return user;
  }

  // 2. Fall back to Bearer header (API clients)
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) {
      const user = await extract(await verifyJwt(token));
      if (user) return user;
    }
  }

  return null;
}

// ── Passwords ──

const BCRYPT_ROUNDS = config.auth.bcryptRounds;

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(
  password: string,
  hash: string
): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/**
 * Validate password strength. Returns error message or null if valid.
 * Rules: 8+ chars, at least one uppercase, one lowercase, one special character.
 */
export function validatePassword(password: string): string | null {
  if (password.length < 8) {
    return "Password must be at least 8 characters long.";
  }
  if (!/[A-Z]/.test(password)) {
    return "Password must contain at least one uppercase letter.";
  }
  if (!/[a-z]/.test(password)) {
    return "Password must contain at least one lowercase letter.";
  }
  if (!/[^A-Za-z0-9]/.test(password)) {
    return "Password must contain at least one special character.";
  }
  return null;
}

// ── Django PBKDF2 migration ──

/**
 * Verify a password against a Django PBKDF2 hash.
 * Django format: "pbkdf2_sha256$<iterations>$<salt>$<hash_b64>"
 * Used for transparent migration of existing users.
 */
export async function verifyDjangoPbkdf2(
  password: string,
  djangoHash: string
): Promise<boolean> {
  try {
    const parts = djangoHash.split("$");
    if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
    const iterations = parseInt(parts[1], 10);
    const salt = parts[2];
    const storedHash = parts[3];

    const derived = await pbkdf2Async(
      password,
      salt,
      iterations,
      32,
      "sha256"
    );
    const derivedB64 = derived.toString("base64");
    return derivedB64 === storedHash;
  } catch {
    return false;
  }
}
