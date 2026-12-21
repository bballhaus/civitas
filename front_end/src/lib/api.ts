/**
 * Frontend API client.
 * Auth is handled via HttpOnly cookies (set by server).
 * All API calls go to same-origin /api/... routes — cookies are sent automatically.
 */

import type { MatchFeedback } from "./user-data";

export type PipelineStatus =
  | "saved"
  | "in_progress"
  | "bid_submitted"
  | "won"
  | "lost"
  | "no_bid";

export const PIPELINE_STATUSES: readonly PipelineStatus[] = [
  "saved",
  "in_progress",
  "bid_submitted",
  "won",
  "lost",
  "no_bid",
] as const;

export interface CurrentUser {
  userId?: string;
  user_id?: number;
  username: string;
  email?: string;
  profile?: AuthMeProfile;
  // Pipeline buckets (one per status). An RFP appears in exactly one bucket
  // — the bucket matching its current match_state.status.
  saved_rfp_ids?: string[];
  in_progress_rfp_ids?: string[];
  bid_submitted_rfp_ids?: string[];
  won_rfp_ids?: string[];
  lost_rfp_ids?: string[];
  no_bid_rfp_ids?: string[];
  match_feedback_by_rfp?: Record<string, MatchFeedback>;
}

export interface RfpTask {
  id: string;
  userId: string;
  rfpId: string;
  label: string;
  dueDate: string | null;
  completedAt: string | null;
  sortOrder: number;
  isCustom: boolean;
  createdAt: string;
}

/** Profile shape returned by GET /api/auth/me/ and GET /api/profile/.
 *
 * The v2 backend returns a `FullProfile` (camelCase fields + child arrays
 * of typed rows like `Capability[]`, `Certification[]`, `WorkArea[]`).
 * Older callers (and locally-cached payloads) may still hand us the v1
 * shape (snake_case + plain string[]), so the mapper accepts either —
 * see `mapBackendProfileToCompanyProfile`. Anything we read off here is
 * therefore typed as `unknown` and validated at extraction time.
 */
export type AuthMeProfile = Record<string, unknown>;

/** Frontend profile shape (dashboard + profile page). */
export interface CompanyProfileFromApi {
  companyName: string;
  industry: string[];
  sizeStatus: string[];
  certifications: string[];
  clearances: string[];
  naicsCodes: string[];
  /** Split out of v2's unified `workAreas` table by `kind` for the v1
   *  dashboard filter UI that still keys by city/county. */
  workCities: string[];
  workCounties: string[];
  /** Flat list of every work area name (city + county + metro + state)
   *  — what the LLM match-summary prompt wants. */
  workAreas: string[];
  specialties: string[];
  capabilities: string[];
  agencyExperience: string[];
  contractTypes: string[];
  contractCount: number;
  totalPastContractValue: string;
  pastPerformance: string;
  strategicGoals: string;
  uploadedFiles?: Array<{
    name: string;
    type: string;
    size: number;
    uploadedAt: string;
    parsed?: boolean;
    uploadedToBackend?: boolean;
    contractId?: string;
  }>;
}

/**
 * Pull a string out of a backend array entry. The v2 backend returns child
 * collections (capabilities, certifications, workAreas, …) as arrays of
 * typed row objects, not plain strings — so the old `String(entry)` path
 * silently produced `"[object Object]"` chips in the LLM prompt. We try
 * each candidate key in order, then fall back to `String(entry)` only when
 * the entry is already a primitive.
 */
function extractStringFromEntry(entry: unknown, keys: readonly string[]): string | null {
  if (entry == null) return null;
  if (typeof entry === "string") return entry;
  if (typeof entry === "number" || typeof entry === "boolean") return String(entry);
  if (typeof entry === "object") {
    const o = entry as Record<string, unknown>;
    for (const key of keys) {
      const v = o[key];
      if (typeof v === "string" && v.trim()) return v;
    }
  }
  return null;
}

/**
 * Clean a string array from backend data:
 * - Accept both flat string arrays (v1) AND arrays of typed row objects (v2):
 *   pass `keys` listing which fields to pull from each row.
 * - Split comma-separated entries into individual items
 * - Remove "null", "undefined", empty strings
 * - Trim whitespace
 * - Title-case each item (e.g. "sacramento" → "Sacramento", "san jose" → "San Jose")
 * - Deduplicate (case-insensitive)
 */
function cleanStringArray(
  arr: unknown,
  opts?: { titleCase?: boolean; keys?: readonly string[] },
): string[] {
  if (!Array.isArray(arr)) return [];
  const doTitleCase = opts?.titleCase ?? false;
  const keys = opts?.keys ?? [];
  const items: string[] = [];
  for (const entry of arr) {
    const str = extractStringFromEntry(entry, keys);
    if (str == null) continue;
    for (const part of str.split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.toLowerCase() === "null" || trimmed.toLowerCase() === "undefined") continue;
      items.push(trimmed);
    }
  }
  const seen = new Map<string, string>();
  for (const item of items) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, doTitleCase ? titleCase(item) : item);
    }
  }
  return [...seen.values()];
}

const TITLE_CASE_LOWER = new Set(["and", "or", "of", "the", "in", "for", "a", "an", "to", "at", "by", "on"]);
function titleCase(s: string): string {
  return s
    .split(/\s+/)
    .map((word, i) => {
      const lower = word.toLowerCase();
      if (i > 0 && TITLE_CASE_LOWER.has(lower)) return lower;
      if (word.length <= 4 && word === word.toUpperCase() && /^[A-Z]/.test(word)) return word;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

export function mapBackendProfileToCompanyProfile(
  p: AuthMeProfile | null | undefined
): CompanyProfileFromApi | null {
  if (!p) return null;
  const pAny = p as Record<string, unknown>;

  // The v2 backend returns FullProfile with camelCase fields + child arrays
  // of typed row objects. Older payloads (cached, v1 endpoints) use
  // snake_case + plain string arrays. Read both shapes through ?? chains.
  const companyName =
    (typeof pAny.companyName === "string" && pAny.companyName) ||
    (typeof pAny.name === "string" && pAny.name) ||
    "";

  const totalRaw =
    pAny.total_past_contract_value ?? pAny.totalPastContractValue ?? pAny.total_contract_value ?? "0";
  const total = String(totalRaw);

  // v2: workAreas is one table with a `kind` discriminator. Split it into
  // cities/counties for the v1 dashboard filter UI that keys by kind, and
  // also surface the flat list under `workAreas` for the LLM payload.
  const workAreasRaw = Array.isArray(pAny.workAreas) ? pAny.workAreas : [];
  const byKind = (kind: string) =>
    workAreasRaw.filter(
      (w): w is Record<string, unknown> =>
        typeof w === "object" && w !== null && (w as Record<string, unknown>).kind === kind,
    );

  const workCitiesSrc = byKind("city");
  const workCountiesSrc = byKind("county");

  return {
    companyName: titleCase(companyName.trim()),
    industry: cleanStringArray(pAny.industry_tags ?? pAny.industry, {
      titleCase: true,
      keys: ["value", "name"],
    }),
    sizeStatus: cleanStringArray(pAny.size_status ?? pAny.sizeStatus, {
      keys: ["value"],
    }),
    certifications: cleanStringArray(pAny.certifications, {
      keys: ["displayName", "value"],
    }),
    clearances: cleanStringArray(pAny.clearances, { keys: ["value"] }),
    naicsCodes: cleanStringArray(pAny.naicsCodes ?? pAny.naics_codes, {
      keys: ["code", "value"],
    }),
    workCities: cleanStringArray(workCitiesSrc.length > 0 ? workCitiesSrc : pAny.work_cities, {
      titleCase: true,
      keys: ["name"],
    }),
    workCounties: cleanStringArray(
      workCountiesSrc.length > 0 ? workCountiesSrc : pAny.work_counties,
      { titleCase: true, keys: ["name"] },
    ),
    workAreas: cleanStringArray(
      workAreasRaw.length > 0 ? workAreasRaw : pAny.work_areas,
      { titleCase: true, keys: ["name"] },
    ),
    specialties: cleanStringArray(pAny.specialties, {
      keys: ["value"],
      titleCase: true,
    }),
    capabilities: cleanStringArray(pAny.capabilities, {
      keys: ["value"],
      titleCase: true,
    }),
    agencyExperience: cleanStringArray(
      pAny.agencyRelationships ?? pAny.agency_experience,
      { keys: ["agencyDisplay", "value"], titleCase: true },
    ),
    contractTypes: [],
    contractCount:
      typeof pAny.contract_count === "number"
        ? pAny.contract_count
        : typeof pAny.contractCount === "number"
          ? pAny.contractCount
          : 0,
    totalPastContractValue: total,
    pastPerformance: "",
    strategicGoals: "",
    uploadedFiles: Array.isArray(pAny.uploaded_documents)
      ? (pAny.uploaded_documents as Array<Record<string, unknown>>).map((d) => ({
          name: (typeof d.title === "string" && d.title) || "document",
          type: "application/octet-stream",
          size: 0,
          uploadedAt: typeof d.created_at === "string" ? d.created_at : "",
          parsed: true,
          uploadedToBackend: true,
          contractId: typeof d.id === "string" ? d.id : undefined,
        }))
      : [],
  };
}

export function getEmptyCompanyProfile(): CompanyProfileFromApi {
  return {
    companyName: "",
    industry: [],
    sizeStatus: [],
    certifications: [],
    clearances: [],
    naicsCodes: [],
    workCities: [],
    workCounties: [],
    workAreas: [],
    specialties: [],
    capabilities: [],
    agencyExperience: [],
    contractTypes: [],
    contractCount: 0,
    totalPastContractValue: "",
    pastPerformance: "",
    strategicGoals: "",
    uploadedFiles: [],
  };
}

const CACHED_USER_KEY = "civitas_current_user";

const LOG_PREFIX = "[Civitas]";

// Auth tokens are now stored in HttpOnly cookies (set by server).
// These legacy functions are kept for backward compatibility but are no-ops.
/** @deprecated Auth is now cookie-based. This always returns null. */
export function getAuthToken(): string | null {
  return null;
}
/** @deprecated Auth is now cookie-based. This is a no-op. */
export function setAuthToken(_token: string): void {}
/** @deprecated Auth is now cookie-based. This is a no-op. */
export function clearAuthToken(): void {}

export function getCachedUser(): { user_id: number; username: string; email?: string } | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = localStorage.getItem(CACHED_USER_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as { user_id?: number; username?: string; email?: string };
    if (typeof data?.username === "string") {
      return { user_id: data.user_id ?? 0, username: data.username, email: data.email };
    }
    return null;
  } catch {
    return null;
  }
}

export function setCachedUser(user: { user_id?: number; username: string; email?: string }): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user));
    console.log(`${LOG_PREFIX} Cache set: username=${user.username}`);
  } catch {
    // ignore
  }
}

export const RFP_STORAGE_KEYS = [
  "civitas_saved_rfps",
  "civitas_not_interested_rfps",
  "civitas_expressed_interest_rfps",
  "civitas_preload_rfp",
] as const;

export function clearUserSpecificStorage(): void {
  if (typeof window === "undefined") return;
  try {
    for (const key of RFP_STORAGE_KEYS) {
      localStorage.removeItem(key);
    }
    localStorage.removeItem("companyProfile");
    localStorage.removeItem("extractedProfileData");
    localStorage.removeItem("uploadedFiles");
    console.log(`${LOG_PREFIX} User-specific storage cleared`);
  } catch {
    // ignore
  }
}

export function clearCachedUser(): void {
  if (typeof window === "undefined") return;
  try {
    localStorage.removeItem(CACHED_USER_KEY);
    clearProfileCache();
    clearUserSpecificStorage();
    console.log(`${LOG_PREFIX} Cache cleared`);
  } catch {
    // ignore
  }
}

let profileCache: { username: string; profile: CompanyProfileFromApi } | null = null;

export function getCachedProfile(userId?: number): CompanyProfileFromApi | null {
  if (profileCache) return profileCache.profile;
  return null;
}

export function setCachedProfile(userId: number | undefined, profile: CompanyProfileFromApi): void {
  const cached = getCachedUser();
  profileCache = { username: cached?.username || "", profile };
}

export function clearProfileCache(): void {
  profileCache = null;
}

/**
 * Fetch current user (and optionally profile) from backend.
 */
export async function getCurrentUser(includeProfile = false): Promise<CurrentUser | null> {
  const url = includeProfile ? "/api/auth/me/?include_profile=1" : "/api/auth/me/";
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.json();
}

/**
 * Fetch profile from backend (S3).
 */
export async function getProfileFromBackend(): Promise<AuthMeProfile> {
  const res = await fetch("/api/profile/");
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || err.error || "Failed to load profile");
  }
  return res.json();
}

/** Response from PATCH /api/user/rfp-status/ — full pipeline snapshot. */
export interface UserRfpStatusResponse {
  saved_rfp_ids: string[];
  in_progress_rfp_ids: string[];
  bid_submitted_rfp_ids: string[];
  won_rfp_ids: string[];
  lost_rfp_ids: string[];
  no_bid_rfp_ids: string[];
  match_feedback_by_rfp?: Record<string, MatchFeedback>;
}

export async function getGeneratedPoe(rfpId: string): Promise<string | null> {
  const res = await fetch(
    `/api/user/generated-poe/?rfp_id=${encodeURIComponent(rfpId)}`
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { plan_of_execution?: string | null };
  return data.plan_of_execution ?? null;
}

export async function getGeneratedProposal(rfpId: string): Promise<string | null> {
  const res = await fetch(
    `/api/user/generated-proposal/?rfp_id=${encodeURIComponent(rfpId)}`
  );
  if (!res.ok) return null;
  const data = (await res.json()) as { proposal?: string | null };
  return data.proposal ?? null;
}

export async function updateUserRfpStatus(payload: {
  set_status?: { rfp_id: string; status: PipelineStatus | null };
  save_generated_poe?: { rfp_id: string; content: string };
  save_generated_proposal?: { rfp_id: string; content: string };
  submit_match_feedback?: { rfp_id: string; rating: "good" | "bad"; reason?: string; match_score: number; match_tier: string };
  remove_match_feedback?: string;
  /** Match track on screen, so the learning log links to the right impression. */
  track?: "prime" | "sub";
}): Promise<UserRfpStatusResponse> {
  const res = await fetch("/api/user/rfp-status/", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { error?: string; detail?: string };
    const msg =
      res.status === 401
        ? "Please log in to save your RFP status."
        : err?.error || err?.detail || `Failed to update (${res.status})`;
    throw new Error(msg);
  }
  return res.json();
}

/** Set (or clear) the pipeline status for an RFP. Shorthand over updateUserRfpStatus. */
export async function setRfpStatus(
  rfpId: string,
  status: PipelineStatus | null,
  track?: "prime" | "sub",
): Promise<UserRfpStatusResponse> {
  return updateUserRfpStatus({ set_status: { rfp_id: rfpId, status }, track });
}

// ── Tasks ──

export async function listTasks(rfpId?: string): Promise<RfpTask[]> {
  const url = rfpId
    ? `/api/tasks?rfp_id=${encodeURIComponent(rfpId)}`
    : "/api/tasks";
  const res = await fetch(url);
  if (!res.ok) return [];
  const data = (await res.json()) as { tasks?: RfpTask[] };
  return data.tasks ?? [];
}

export async function createTask(input: {
  rfp_id: string;
  label: string;
  due_date?: string | null;
}): Promise<RfpTask> {
  const res = await fetch("/api/tasks", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to create task (${res.status})`);
  }
  const data = (await res.json()) as { task: RfpTask };
  return data.task;
}

export async function updateTask(
  taskId: string,
  patch: { label?: string; due_date?: string | null; completed?: boolean },
): Promise<RfpTask> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to update task (${res.status})`);
  }
  const data = (await res.json()) as { task: RfpTask };
  return data.task;
}

export async function deleteTask(taskId: string): Promise<void> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 204) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Failed to delete task (${res.status})`);
  }
}

/** Payload for PATCH /api/profile/ */
export interface ProfilePatchPayload {
  name?: string;
  contract_count?: number;
  certifications?: string[];
  clearances?: string[];
  naics_codes?: string[];
  industry_tags?: string[];
  work_cities?: string[];
  work_counties?: string[];
  capabilities?: string[];
  agency_experience?: string[];
}

export async function saveProfileToBackend(payload: ProfilePatchPayload): Promise<AuthMeProfile> {
  const res = await fetch("/api/profile/", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const msg = err.detail || err.error || "Failed to save profile";
    if (res.status === 401) {
      throw new Error("Your session may have expired. Please log out and log back in, then try saving again.");
    }
    throw new Error(msg);
  }
  return res.json();
}

export async function listContracts(): Promise<Array<{ id: string; title: string; document: string }>> {
  const res = await fetch("/api/contracts/");
  if (!res.ok) return [];
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export async function uploadContractDocument(
  file: File,
  title?: string
): Promise<{ id: string; title: string; document: string }> {
  const formData = new FormData();
  formData.append("document", file);
  formData.append("title", title ?? file.name ?? "document");
  formData.append("extract", "true");

  const res = await fetch("/api/contracts/", {
    method: "POST",
    body: formData,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const detailStr = err.detail ? (typeof err.detail === "string" ? err.detail : JSON.stringify(err.detail)) : "";
    const docStr = err.document != null
      ? (Array.isArray(err.document) ? err.document.join(", ") : String(err.document))
      : "";
    const msg = err.error || detailStr || docStr || `Upload failed (${res.status})`;
    throw new Error(msg.trim() || "Failed to upload document");
  }
  const data = await res.json();
  return { id: data.id, title: data.title ?? title ?? file.name, document: data.document ?? "" };
}

export async function deleteContractDocument(contractId: string): Promise<void> {
  const res = await fetch(`/api/contracts/${encodeURIComponent(contractId)}/`, {
    method: "DELETE",
  });
  if (!res.ok && res.status !== 204) {
    const err = await res.json().catch(() => ({}));
    const msg = err.detail ?? err.error ?? `Delete failed (${res.status})`;
    throw new Error(typeof msg === "string" ? msg : JSON.stringify(msg));
  }
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await fetch("/api/auth/change-password/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      current_password: currentPassword,
      new_password: newPassword,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Password change failed");
  }
}

async function postAccountAction(
  path: string,
  body: Record<string, string>,
  fallbackError: string,
): Promise<{ message?: string }> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || fallbackError);
  return data;
}

/** Emails a confirmation link to the new address; returns the message to show. */
export async function requestEmailChange(
  newEmail: string,
  currentPassword: string,
): Promise<string> {
  const data = await postAccountAction(
    "/api/auth/change-email",
    { new_email: newEmail, current_password: currentPassword },
    "Email change failed",
  );
  return data.message ?? "Check your new email for a confirmation link.";
}

/** Ends every session for the account, including this one. */
export async function logoutEverywhere(): Promise<void> {
  const res = await fetch("/api/auth/logout-all", { method: "POST" });
  if (!res.ok) throw new Error("Couldn't sign out of all devices");
  clearCachedUser();
}

/** Permanently deletes the account and its data. */
export async function deleteAccount(currentPassword: string): Promise<void> {
  await postAccountAction(
    "/api/auth/delete-account",
    { current_password: currentPassword },
    "Account deletion failed",
  );
  clearCachedUser();
}

export async function logout(router: { push: (path: string) => void }) {
  try {
    await fetch("/api/auth/logout/", {
      method: "POST",
    });
  } catch {
    // Still redirect
  }
  // Cookie is cleared server-side; clear local caches
  clearCachedUser();
  router.push("/login");
}

// Keep getApiBase export for any code that still imports it (will return empty string)
export function getApiBase(): string {
  return "";
}
