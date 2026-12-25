"use client";

import {
  Banknote,
  Bike,
  Database,
  Globe,
  GraduationCap,
  Lock,
  ShieldCheck,
  Sparkles,
  Store,
  UserCircle2,
  Users,
} from "lucide-react";
import { CurrencyCode } from "@/lib/currency";
import { I18N, Lang } from "@/lib/i18n";
import { AuthUserProfile, RoleTab } from "@/lib/types";

interface NavbarProps {
  activeTab: RoleTab;
  lang: Lang;
  currency: CurrencyCode;
  detectedCountry: string;
  dbConnected: boolean;
  verifiedStudentName: string | null;
  authUser: AuthUserProfile | null;
  rbacLocked: boolean;
  onSelectTab: (tab: RoleTab) => void;
  onToggleLang: () => void;
  onToggleCurrency: () => void;
  onOpenVerify: () => void;
  onOpenAuth: () => void;
}

export function Navbar({
  activeTab,
  lang,
  currency,
  detectedCountry,
  dbConnected,
  verifiedStudentName,
  authUser,
  rbacLocked,
  onSelectTab,
  onToggleLang,
  onToggleCurrency,
  onOpenVerify,
  onOpenAuth,
}: NavbarProps) {
  const t = I18N[lang];
  const tabs: Array<{ id: RoleTab; label: string; icon: typeof Users }> = [
    { id: "student", label: t.tabs.student, icon: Users },
    { id: "restaurant", label: t.tabs.restaurant, icon: Store },
    { id: "courier", label: t.tabs.courier, icon: Bike },
    { id: "admin", label: t.tabs.admin, icon: ShieldCheck },
  ];

  const isTabLocked = (id: RoleTab) =>
    Boolean(rbacLocked && authUser && authUser.role !== "admin" && authUser.role !== id);

  return (
    <header className="mb-6 flex flex-col gap-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-5 backdrop-blur">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
          <Sparkles className="h-3.5 w-3.5" /> {t.badge}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-medium ${
              dbConnected
                ? "border border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                : "border border-amber-500/30 bg-amber-500/10 text-amber-300"
            }`}
          >
            <Database className="h-3 w-3" />
            <span>{dbConnected ? t.dbLive : t.dbDemo}</span>
          </span>
          <button
            type="button"
            onClick={onOpenVerify}
            className="inline-flex items-center gap-1.5 rounded-full border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 font-medium text-sky-300 hover:bg-sky-500/20"
          >
            <GraduationCap className="h-3.5 w-3.5" />
            <span>{verifiedStudentName ? t.verifiedStudent : t.verifyStudent}</span>
          </button>
          <button
            type="button"
            onClick={onOpenAuth}
            className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 font-medium ${
              authUser
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                : "border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
            }`}
          >
            <UserCircle2 className="h-3.5 w-3.5" />
            <span>
              {authUser
                ? `${authUser.role.toUpperCase()} · ${
                    rbacLocked ? t.roleLockedPill : t.demoModePill
                  }`
                : t.signInBtn}
            </span>
          </button>
          <button
            type="button"
            onClick={onToggleCurrency}
            title={
              lang === "uz"
                ? "Avtomatik: O'zbekiston → so'm, chet el → USD. O'zgartirish uchun bosing."
                : "Auto: UZ → so'm, Abroad → USD. Click to switch."
            }
            className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 font-semibold text-amber-200 hover:bg-amber-500/20"
          >
            <Banknote className="h-3.5 w-3.5" />
            <span>{currency === "UZS" ? "UZS · so'm" : "USD · $"}</span>
            {detectedCountry && detectedCountry !== "UNKNOWN" && (
              <span className="rounded bg-amber-500/20 px-1 text-[10px] text-amber-100">
                {detectedCountry}
              </span>
            )}
          </button>
          <button
            type="button"
            onClick={onToggleLang}
            className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 font-semibold text-emerald-200 hover:bg-emerald-500/20"
          >
            <Globe className="h-3.5 w-3.5" />
            <span>{t.langSwitchLabel}</span>
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
            Student Food AI
          </h1>
          <p className="mt-1 text-sm text-slate-400">{t.subtitle}</p>
        </div>
        <nav className="flex flex-wrap gap-2" aria-label="Role selector">
          {tabs.map(({ id, label, icon: Icon }) => {
            const locked = isTabLocked(id);
            return (
              <button
                key={id}
                type="button"
                disabled={locked}
                title={locked ? `${t.roleLockedPill} (${authUser?.role})` : undefined}
                onClick={() => onSelectTab(id)}
                className={`flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition ${
                  activeTab === id
                    ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
                    : locked
                    ? "cursor-not-allowed border border-slate-800 bg-slate-900/50 text-slate-600"
                    : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
                }`}
              >
                {locked ? <Lock className="h-3.5 w-3.5" /> : <Icon className="h-4 w-4" />}
                <span>{label}</span>
              </button>
            );
          })}
        </nav>
      </div>
    </header>
  );
}