"use client";

// Account section of the profile page: sign-in details, password, sessions,
// data export and account deletion. None of this is part of the matching
// profile, so it sits outside EditableSection and each action saves on its
// own.

import { useEffect, useState } from "react";
import Link from "next/link";
import {
  changePassword,
  deleteAccount,
  logoutEverywhere,
  requestEmailChange,
} from "@/lib/api";

export interface AccountInfo {
  username: string;
  email: string;
  emailVerified: boolean;
}

const inputClass =
  "w-full px-3 py-2 border border-slate-300 rounded-lg bg-white text-slate-700 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-[#3C89C6] focus:border-transparent transition-colors";
const labelClass = "block text-sm font-semibold text-slate-700 mb-1.5";
const headingClass = "text-xs font-bold uppercase tracking-wider text-slate-400";
const secondaryBtn =
  "px-3 py-1.5 rounded-lg bg-white border border-slate-300 text-xs font-semibold text-slate-700 hover:bg-slate-50 hover:border-[#3C89C6]/60 hover:text-[#3C89C6] disabled:opacity-50 transition-colors";
const primaryBtn =
  "px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-semibold shadow-sm shadow-emerald-600/25 hover:bg-emerald-700 disabled:opacity-60 disabled:cursor-not-allowed transition-colors";
const dangerBtn =
  "px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-semibold shadow-sm shadow-red-600/25 hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed transition-colors";

// Result of the emailed confirmation link, passed back as ?email_change=...
const EMAIL_CHANGE_NOTICES: Record<string, { ok: boolean; text: string }> = {
  done: { ok: true, text: "Your email has been changed." },
  invalid: {
    ok: false,
    text: "That confirmation link is invalid or has expired. Request the change again.",
  },
  taken: {
    ok: false,
    text: "That email now belongs to another account, so it wasn't changed.",
  },
};

type Panel = "email" | "password" | "signout" | "delete" | null;

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

export function AccountSection({ account }: { account: AccountInfo | null }) {
  const [panel, setPanel] = useState<Panel>(null);
  // Outcome of an email-change link (?email_change=...). Reading the URL in
  // the initializer is safe: this section only mounts in the browser, after
  // the profile has loaded.
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(() => {
    const result = new URLSearchParams(window.location.search).get("email_change");
    return result ? (EMAIL_CHANGE_NOTICES[result] ?? null) : null;
  });

  // Drop the parameter from the URL so a refresh doesn't repeat the notice.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has("email_change")) return;
    url.searchParams.delete("email_change");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
  }, []);

  const open = (next: Panel) => {
    setNotice(null);
    setPanel(next);
  };
  const finish = (text: string) => {
    setPanel(null);
    setNotice({ ok: true, text });
  };
  const close = () => setPanel(null);

  return (
    <div
      id="account"
      className="scroll-mt-24 bg-white/80 backdrop-blur-sm rounded-2xl border border-white/60 shadow-lg shadow-slate-200/50"
    >
      <div className="px-5 py-3.5 bg-gradient-to-r from-slate-50/60 to-white/60 border-b border-slate-100 flex items-center gap-2.5 rounded-t-2xl">
        <span className="w-7 h-7 rounded-lg bg-gradient-to-br from-slate-500 to-slate-600 flex items-center justify-center text-white shadow-sm shrink-0">
          <svg className="w-3.5 h-3.5" fill="currentColor" viewBox="0 0 8 8">
            <circle cx="4" cy="4" r="3" />
          </svg>
        </span>
        <h2 className="text-sm font-bold text-slate-900">Account</h2>
      </div>

      <div className="p-5 space-y-4">
        {notice && (
          <p
            role="status"
            className={`text-sm font-semibold rounded-lg px-3 py-2 ${
              notice.ok ? "bg-emerald-50 text-emerald-800" : "bg-red-50 text-red-700"
            }`}
          >
            {notice.text}
          </p>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
          <div>
            <p className={headingClass}>Username</p>
            <p className="mt-0.5 text-slate-800 font-medium">{account?.username ?? "Not set"}</p>
          </div>
          <div>
            <p className={headingClass}>Email</p>
            <p className="mt-0.5 text-slate-800 font-medium break-all">
              {account?.email ?? "Not set"}
            </p>
            {account && !account.emailVerified && (
              <p className="text-xs text-amber-700 mt-0.5">Not verified yet</p>
            )}
          </div>
        </div>

        <div className="pt-4 border-t border-slate-200/70">
          <p className={headingClass}>Sign-in</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => open("email")} className={secondaryBtn}>
              Change email
            </button>
            <button type="button" onClick={() => open("password")} className={secondaryBtn}>
              Change password
            </button>
            <button type="button" onClick={() => open("signout")} className={secondaryBtn}>
              Sign out of all devices
            </button>
          </div>
          {panel === "email" && <ChangeEmailForm onDone={finish} onCancel={close} />}
          {panel === "password" && (
            <ChangePasswordForm onDone={() => finish("Password changed.")} onCancel={close} />
          )}
          {panel === "signout" && <SignOutEverywhere onCancel={close} />}
        </div>

        <div className="pt-4 border-t border-slate-200/70">
          <p className={headingClass}>Your data</p>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <a href="/api/auth/export" download className={secondaryBtn}>
              Download my data
            </a>
            <button
              type="button"
              onClick={() => open("delete")}
              className="px-3 py-1.5 rounded-lg bg-white border border-red-200 text-xs font-semibold text-red-700 hover:bg-red-50 transition-colors"
            >
              Delete account
            </button>
          </div>
          {panel === "delete" && account && (
            <DeleteAccountForm username={account.username} onCancel={close} />
          )}
        </div>

        <p className="pt-4 border-t border-slate-200/70 text-xs text-slate-500 flex gap-4">
          <Link href="/privacy" className="hover:underline">
            Privacy Policy
          </Link>
          <Link href="/terms" className="hover:underline">
            Terms of Service
          </Link>
        </p>
      </div>
    </div>
  );
}

function FormError({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <p className="text-sm text-red-600" role="alert">
      {error}
    </p>
  );
}

function ChangeEmailForm({
  onDone,
  onCancel,
}: {
  onDone: (message: string) => void;
  onCancel: () => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      onDone(await requestEmailChange(email, password));
    } catch (err) {
      setError(errorText(err, "Email change failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-3 max-w-sm">
      <p className="text-xs text-slate-500">
        We&apos;ll send a confirmation link to the new address. Your email changes once you
        open it.
      </p>
      <div>
        <label htmlFor="account-new-email" className={labelClass}>
          New email
        </label>
        <input
          id="account-new-email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          className={inputClass}
        />
      </div>
      <div>
        <label htmlFor="account-email-password" className={labelClass}>
          Current password
        </label>
        <input
          id="account-email-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputClass}
        />
      </div>
      <FormError error={error} />
      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className={primaryBtn}>
          {saving ? "Sending…" : "Send confirmation link"}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={secondaryBtn}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function ChangePasswordForm({
  onDone,
  onCancel,
}: {
  onDone: () => void;
  onCancel: () => void;
}) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirm) {
      setError("The new passwords don't match.");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await changePassword(current, next);
      onDone();
    } catch (err) {
      setError(errorText(err, "Password change failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-3 max-w-sm">
      <p className="text-xs text-slate-500">
        Changing your password signs you out on every other device.
      </p>
      <div>
        <label htmlFor="account-current-password" className={labelClass}>
          Current password
        </label>
        <input
          id="account-current-password"
          type="password"
          autoComplete="current-password"
          required
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          className={inputClass}
        />
        <Link
          href="/forgot-password"
          className="inline-block mt-1 text-xs font-semibold text-[#3C89C6] hover:underline"
        >
          Forgot it? Reset by email
        </Link>
      </div>
      <div>
        <label htmlFor="account-new-password" className={labelClass}>
          New password
        </label>
        <input
          id="account-new-password"
          type="password"
          autoComplete="new-password"
          required
          value={next}
          onChange={(e) => setNext(e.target.value)}
          className={inputClass}
        />
        <p className="text-xs text-slate-500 mt-1">
          At least 8 characters, with an uppercase letter, a lowercase letter and a special
          character.
        </p>
      </div>
      <div>
        <label htmlFor="account-confirm-password" className={labelClass}>
          Confirm new password
        </label>
        <input
          id="account-confirm-password"
          type="password"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          className={inputClass}
        />
      </div>
      <FormError error={error} />
      <div className="flex items-center gap-2">
        <button type="submit" disabled={saving} className={primaryBtn}>
          {saving ? "Saving…" : "Save new password"}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={secondaryBtn}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function SignOutEverywhere({ onCancel }: { onCancel: () => void }) {
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setWorking(true);
    setError(null);
    try {
      await logoutEverywhere();
      window.location.assign("/login");
    } catch (err) {
      setError(errorText(err, "Couldn't sign out of all devices"));
      setWorking(false);
    }
  };

  return (
    <div className="mt-3 space-y-3 max-w-sm">
      <p className="text-sm text-slate-700">
        This signs you out everywhere, including this browser. You&apos;ll need to sign in
        again.
      </p>
      <FormError error={error} />
      <div className="flex items-center gap-2">
        <button type="button" onClick={confirm} disabled={working} className={primaryBtn}>
          {working ? "Signing out…" : "Sign out everywhere"}
        </button>
        <button type="button" onClick={onCancel} disabled={working} className={secondaryBtn}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function DeleteAccountForm({
  username,
  onCancel,
}: {
  username: string;
  onCancel: () => void;
}) {
  const [typed, setTyped] = useState("");
  const [password, setPassword] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const matches = typed.trim().toLowerCase() === username.toLowerCase();

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!matches) return;
    setWorking(true);
    setError(null);
    try {
      await deleteAccount(password);
      window.location.assign("/");
    } catch (err) {
      setError(errorText(err, "Account deletion failed"));
      setWorking(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      className="mt-3 space-y-3 max-w-sm rounded-xl border border-red-200 bg-red-50/50 p-4"
    >
      <p className="text-sm text-slate-800">
        This permanently deletes your account, your profile, your uploaded contracts and your
        saved bids. <strong>It cannot be undone.</strong>
      </p>
      <div>
        <label htmlFor="account-delete-username" className={labelClass}>
          Type your username (<span className="font-mono">{username}</span>) to confirm
        </label>
        <input
          id="account-delete-username"
          type="text"
          autoComplete="off"
          required
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          className={inputClass}
        />
      </div>
      <div>
        <label htmlFor="account-delete-password" className={labelClass}>
          Current password
        </label>
        <input
          id="account-delete-password"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          className={inputClass}
        />
      </div>
      <FormError error={error} />
      <div className="flex items-center gap-2">
        <button type="submit" disabled={working || !matches} className={dangerBtn}>
          {working ? "Deleting…" : "Delete my account"}
        </button>
        <button type="button" onClick={onCancel} disabled={working} className={secondaryBtn}>
          Cancel
        </button>
      </div>
    </form>
  );
}
