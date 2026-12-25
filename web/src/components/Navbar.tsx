"use client";

import {
  Banknote,
  Bike,
  Globe,
  GraduationCap,
  LogOut,
  ShieldCheck,
  Store,
  UserCircle2,
  Utensils,
} from "lucide-react";
import { CurrencyCode } from "@/lib/currency";
import { Lang } from "@/lib/i18n";
import { AuthUserProfile, RoleTab } from "@/lib/types";

interface NavbarProps {
  lang: Lang;
  currency: CurrencyCode;
  detectedCountry: string;
  authUser: AuthUserProfile;
  verifiedStudentName?: string | null;
  onToggleLang: () => void;
  onToggleCurrency: () => void;
  onOpenVerify?: () => void;
  onSignOut: () => void;
}

const ROLE_META: Record<
  RoleTab,
  { uz: string; en: string; badge: string; icon: typeof GraduationCap }
> = {
  student: {
    uz: "Talaba Kabineti",
    en: "Student Cabinet",
    badge: "border-emerald-500/30 bg-emerald-500/15 text-emerald-300",
    icon: GraduationCap,
  },
  restaurant: {
    uz: "Restoran Kabineti",
    en: "Restaurant Cabinet",
    badge: "border-amber-500/30 bg-amber-500/15 text-amber-300",
    icon: Store,
  },
  courier: {
    uz: "Kuryer Kabineti",
    en: "Courier Cabinet",
    badge: "border-sky-500/30 bg-sky-500/15 text-sky-300",
    icon: Bike,
  },
  admin: {
    uz: "Admin Panel",
    en: "Admin Panel",
    badge: "border-amber-500/40 bg-amber-500/15 text-amber-200",
    icon: ShieldCheck,
  },
};

export function Navbar({
  lang,
  currency,
  detectedCountry,
  authUser,
  verifiedStudentName,
  onToggleLang,
  onToggleCurrency,
  onOpenVerify,
  onSignOut,
}: NavbarProps) {
  const meta = ROLE_META[authUser.role];
  const RoleIcon = meta.icon;

  return (
    <header className="mb-4 rounded-2xl border border-slate-800 bg-slate-900/80 p-3.5 backdrop-blur sm:p-4">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
        {/* Row 1: Brand + Compact Sign Out on Mobile */}
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-teal-500 text-slate-950 shadow-lg shadow-emerald-500/20">
              <Utensils className="h-4 w-4" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="truncate text-base font-bold tracking-tight text-white sm:text-lg">
                  <span>Student Food AI</span>
                </h1>
                <span
                  className={`hidden items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold sm:inline-flex ${meta.badge}`}
                >
                  <RoleIcon className="h-3 w-3" />
                  <span>{lang === "uz" ? meta.uz : meta.en}</span>
                </span>
              </div>
              <div className="flex items-center gap-1 truncate text-[11px] text-slate-400">
                <UserCircle2 className="h-3 w-3 shrink-0 text-slate-400" />
                <span className="truncate font-medium text-slate-200">{authUser.fullName}</span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onSignOut}
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/20 sm:hidden"
          >
            <LogOut className="h-3 w-3" />
            <span>{lang === "uz" ? "Chiqish" : "Exit"}</span>
          </button>
        </div>

        {/* Row 2: Compact Horizontal Pills */}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {authUser.role === "student" && onOpenVerify && (
            <button
              type="button"
              onClick={onOpenVerify}
              className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 font-medium text-sky-300 hover:bg-sky-500/20"
            >
              <GraduationCap className="h-3.5 w-3.5" />
              <span>
                {verifiedStudentName
                  ? lang === "uz"
                    ? "ID ✓"
                    : "ID ✓"
                  : lang === "uz"
                  ? "ID"
                  : "ID"}
              </span>
            </button>
          )}
          <button
            type="button"
            onClick={onToggleCurrency}
            className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 font-semibold text-amber-200 hover:bg-amber-500/20"
          >
            <Banknote className="h-3.5 w-3.5" />
            <span>{currency === "UZS" ? "so'm" : "USD"}</span>
            {detectedCountry && detectedCountry !== "UNKNOWN" && (
              <span className="rounded bg-amber-500/20 px-1 text-[9px] text-amber-100">
                {detectedCountry}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onToggleLang}
            className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 font-semibold text-emerald-200 hover:bg-emerald-500/20"
          >
            <Globe className="h-3.5 w-3.5" />
            <span>{lang === "uz" ? "EN" : "UZ"}</span>
          </button>
          <button
            type="button"
            onClick={onSignOut}
            className="hidden items-center gap-1 rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 font-semibold text-rose-300 hover:bg-rose-500/20 sm:inline-flex"
          >
            <LogOut className="h-3.5 w-3.5" />
            <span>{lang === "uz" ? "Chiqish" : "Sign Out"}</span>
          </button>
        </div>
      </div>
    </header>
  );
}
