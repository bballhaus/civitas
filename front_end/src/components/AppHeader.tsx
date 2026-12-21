"use client";

import { useEffect, useSyncExternalStore } from "react";
import { useRouter, usePathname } from "next/navigation";
import { logout } from "@/lib/api";

const NAV_LINKS = [
  {
    label: "Home",
    href: "/home",
    icon: (
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M3 12l2-2m0 0l7-7 7 7M5 10v10a1 1 0 001 1h3m10-11l2 2m-2-2v10a1 1 0 01-1 1h-3m-4 0a1 1 0 01-1-1v-4a1 1 0 011-1h2a1 1 0 011 1v4a1 1 0 01-1 1h-2z" />
      </svg>
    ),
  },
  {
    label: "View Matches",
    href: "/matches",
    icon: (
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
      </svg>
    ),
  },
  {
    label: "Tracker",
    href: "/tracker",
    icon: (
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
      </svg>
    ),
  },
  {
    label: "Contracts",
    href: "/contracts",
    icon: (
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
      </svg>
    ),
  },
  {
    label: "Profile",
    href: "/profile/v2",
    icon: (
      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
      </svg>
    ),
  },
] as const;

let memoryTheme: boolean | null = null;

function subscribeTheme(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = () => {
    memoryTheme = null;
    onStoreChange();
  };
  const onLocalChange = () => onStoreChange();
  window.addEventListener("storage", onStorage);
  window.addEventListener("civitas-theme-change", onLocalChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("civitas-theme-change", onLocalChange);
  };
}

function getThemeSnapshot(): boolean {
  if (memoryTheme !== null) return memoryTheme;
  try {
    return localStorage.getItem("civitas-theme") === "dark";
  } catch {
    return false;
  }
}

function getServerThemeSnapshot(): boolean {
  return false;
}

export function AppHeader() {
  const router = useRouter();
  const pathname = usePathname();
  const dark = useSyncExternalStore(
    subscribeTheme,
    getThemeSnapshot,
    getServerThemeSnapshot,
  );

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  const toggleTheme = () => {
    const next = !dark;
    memoryTheme = next;
    try {
      localStorage.setItem("civitas-theme", next ? "dark" : "light");
    } catch {
      // Ignore storage access errors; memoryTheme preserves toggle state for this session
    }
    window.dispatchEvent(new Event("civitas-theme-change"));
  };

  const handleNavClick = (e: React.MouseEvent, href: string) => {
    e.preventDefault();
    router.push(href);
  };

  return (
    <nav className="sticky top-0 bg-white/95 backdrop-blur-sm border-b border-slate-200 z-10 shadow-sm">
      <div className="max-w-full mx-auto px-3 sm:px-6 md:px-8 py-2.5 sm:py-3 flex items-center justify-between gap-2 min-w-0">
        {/* Logo — shrink-0 + min-w-0 on parent so it never overlaps */}
        <a
          href="/home"
          onClick={(e) => handleNavClick(e, "/home")}
          className="flex items-center gap-1.5 sm:gap-2.5 shrink-0 min-w-0 group"
          aria-label="Civitas Home"
        >
          <img src="/logo.png" alt="" className="h-8 w-8 sm:h-10 sm:w-10 transition-transform group-hover:scale-105 shrink-0" />
          <span className="text-lg sm:text-xl font-extrabold tracking-tight text-slate-900 truncate">
            Civitas
          </span>
        </a>

        {/* Navigation tabs — icon-only on mobile to prevent overflow */}
        <div className="flex items-center gap-0.5 sm:gap-1 shrink min-w-0">
          {NAV_LINKS.map(({ label, href, icon }) => {
            const isActive =
              pathname === href || pathname.startsWith(href + "/");
            return (
              <a
                key={href}
                href={href}
                onClick={(e) => handleNavClick(e, href)}
                title={label}
                className={`flex items-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-2 text-sm rounded-lg transition-all duration-150 cursor-pointer shrink-0 ${
                  isActive
                    ? "font-bold bg-[#3C89C6]/10 text-[#3C89C6] shadow-sm ring-1 ring-[#3C89C6]/20"
                    : "font-semibold text-slate-500 hover:text-slate-900 hover:bg-slate-50"
                }`}
              >
                <span className={isActive ? "text-[#3C89C6]" : "text-slate-400"} aria-hidden="true">
                  {icon}
                </span>
                <span className="hidden sm:inline">{label}</span>
              </a>
            );
          })}

          <div className="w-px h-5 sm:h-6 bg-slate-200 mx-1 sm:mx-2 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={toggleTheme}
            title={dark ? "Switch to light mode" : "Switch to dark mode"}
            aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
            className="flex items-center justify-center p-2 text-sm font-semibold text-slate-500 hover:text-slate-900 rounded-lg border border-slate-200 hover:bg-slate-50 transition-all duration-150 shrink-0"
          >
            {dark ? (
              <svg className="w-4 h-4 text-amber-400" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
              </svg>
            ) : (
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
              </svg>
            )}
          </button>

          <button
            type="button"
            onClick={() => logout(router)}
            title="Log out"
            className="flex items-center gap-1.5 sm:gap-2 px-2 sm:px-4 py-2 text-sm font-semibold text-slate-500 hover:text-white rounded-lg border border-slate-200 hover:bg-red-500 hover:border-red-500 hover:shadow-md transition-all duration-150 shrink-0"
          >
            <svg className="w-4 h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
            </svg>
            <span className="hidden sm:inline">Log out</span>
          </button>
        </div>
      </div>
    </nav>
  );
}
