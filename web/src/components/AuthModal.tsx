"use client";

import { FormEvent, useState } from "react";
import { Lock, LogOut, ShieldCheck, UserCheck, X } from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";
import { getSupabaseBrowser } from "@/lib/supabase";
import { AuthUserProfile, RoleTab } from "@/lib/types";

interface AuthModalProps {
  lang: Lang;
  open: boolean;
  authUser: AuthUserProfile | null;
  rbacLocked: boolean;
  onClose: () => void;
  onAuthChange: (user: AuthUserProfile | null) => void;
  onToggleRbacLock: (locked: boolean) => void;
  onNotify: (msg: string) => void;
}

const ROLE_LIST: RoleTab[] = ["student", "restaurant", "courier", "admin"];

export function AuthModal({
  lang,
  open,
  authUser,
  rbacLocked,
  onClose,
  onAuthChange,
  onToggleRbacLock,
  onNotify,
}: AuthModalProps) {
  const t = I18N[lang].authModal;
  const tabLabels = I18N[lang].tabs;
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [role, setRole] = useState<RoleTab>("student");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!open) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const sb = getSupabaseBrowser();
    if (!sb) {
      setErrorMsg("Supabase Auth is not configured in this environment.");
      return;
    }
    setBusy(true);
    try {
      if (mode === "login") {
        const { data, error } = await sb.auth.signInWithPassword({
          email: email.trim(),
          password,
        });
        if (error) {
          setErrorMsg(error.message);
        } else if (data.user) {
          const rawRole = String(data.user.user_metadata?.role ?? "student");
          const safeRole: RoleTab = ROLE_LIST.includes(rawRole as RoleTab)
            ? (rawRole as RoleTab)
            : "student";
          onAuthChange({
            id: data.user.id,
            email: data.user.email ?? email.trim(),
            fullName: String(data.user.user_metadata?.full_name ?? data.user.email ?? "User"),
            role: safeRole,
            source: "supabase",
          });
          onNotify(`Signed in as ${safeRole.toUpperCase()} (${data.user.email})`);
          onClose();
        }
      } else {
        const { data, error } = await sb.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: {
              full_name: fullName.trim() || email.trim().split("@")[0],
              role,
            },
          },
        });
        if (error) {
          setErrorMsg(error.message);
        } else if (data.user) {
          onAuthChange({
            id: data.user.id,
            email: data.user.email ?? email.trim(),
            fullName: fullName.trim() || email.trim().split("@")[0],
            role,
            source: "supabase",
          });
          onNotify(
            data.session
              ? `Account created & signed in as ${role.toUpperCase()}!`
              : "Account created! Check your email to confirm (or use 1-Click Demo Role below)."
          );
          onClose();
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSignOut = async () => {
    const sb = getSupabaseBrowser();
    if (sb && authUser?.source === "supabase") {
      await sb.auth.signOut();
    }
    onAuthChange(null);
    onToggleRbacLock(false);
    onNotify("Signed out — back to open Demo Mode.");
    onClose();
  };

  const handleQuickDemoRole = (targetRole: RoleTab) => {
    onAuthChange({
      id: `demo-${targetRole}`,
      email: `${targetRole}@studentfood.ai`,
      fullName: `Demo ${tabLabels[targetRole]}`,
      role: targetRole,
      source: "demo",
    });
    onNotify(`Demo session active: ${tabLabels[targetRole]}`);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="max-h-[90vh] w-full max-w-md overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl">
        <div className="mb-3 flex items-center justify-between">
          <div className="flex items-center gap-2 text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
            <h3 className="text-base font-bold text-white">{t.title}</h3>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <p className="mb-4 text-xs text-slate-400">{t.subtitle}</p>

        {authUser ? (
          <div className="mb-4 space-y-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-4 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-slate-300">{t.signedInAs}</div>
                <div className="text-sm font-semibold text-white">{authUser.fullName}</div>
                <div className="font-mono text-[11px] text-slate-300">{authUser.email}</div>
              </div>
              <span className="rounded-full bg-emerald-500/20 px-2.5 py-1 font-semibold uppercase text-emerald-300">
                {authUser.role} · {authUser.source}
              </span>
            </div>

            <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-950/60 px-3 py-2 text-slate-200">
              <input
                type="checkbox"
                checked={rbacLocked}
                onChange={(e) => onToggleRbacLock(e.target.checked)}
                className="accent-emerald-500"
              />
              <Lock className="h-3.5 w-3.5 text-amber-300" />
              <span>{t.rbacToggleLabel}</span>
            </label>

            <button
              type="button"
              onClick={() => void handleSignOut()}
              className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/15 py-2 font-semibold text-rose-300 hover:bg-rose-500/25"
            >
              <LogOut className="h-3.5 w-3.5" /> {t.signOutBtn}
            </button>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSubmit(e)} className="mb-4 space-y-3 text-xs">
            <div className="flex gap-2 rounded-xl bg-slate-950 p-1">
              <button
                type="button"
                onClick={() => {
                  setMode("login");
                  setErrorMsg(null);
                }}
                className={`flex-1 rounded-lg py-1.5 font-semibold ${
                  mode === "login" ? "bg-emerald-500 text-slate-950" : "text-slate-300"
                }`}
              >
                {t.loginTab}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("signup");
                  setErrorMsg(null);
                }}
                className={`flex-1 rounded-lg py-1.5 font-semibold ${
                  mode === "signup" ? "bg-emerald-500 text-slate-950" : "text-slate-300"
                }`}
              >
                {t.signupTab}
              </button>
            </div>

            {mode === "signup" && (
              <>
                <div>
                  <label className="mb-1 block text-slate-300">{t.fullName}</label>
                  <input
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-slate-300">{t.role}</label>
                  <select
                    value={role}
                    onChange={(e) => setRole(e.target.value as RoleTab)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
                  >
                    {ROLE_LIST.map((r) => (
                      <option key={r} value={r}>
                        {tabLabels[r]}
                      </option>
                    ))}
                  </select>
                </div>
              </>
            )}

            <div>
              <label className="mb-1 block text-slate-300">{t.email}</label>
              <input
                required
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </div>
            <div>
              <label className="mb-1 block text-slate-300">{t.password}</label>
              <input
                required
                type="password"
                autoComplete={mode === "login" ? "current-password" : "new-password"}
                minLength={6}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-white"
              />
            </div>

            {errorMsg && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">
                {errorMsg}
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              {busy ? t.working : mode === "login" ? t.loginSubmit : t.signupSubmit}
            </button>
          </form>
        )}

        <div className="border-t border-slate-800 pt-3">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-sky-300">
            <UserCheck className="h-3.5 w-3.5" /> {t.quickDemoTitle}
          </div>
          <div className="grid grid-cols-2 gap-2 text-xs">
            {ROLE_LIST.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => handleQuickDemoRole(r)}
                className="rounded-lg border border-slate-700 bg-slate-800/80 px-3 py-1.5 font-medium text-slate-200 hover:border-emerald-500/50 hover:text-emerald-300"
              >
                {tabLabels[r]}
              </button>
            ))}
          </div>
          <p className="mt-2 text-[11px] text-slate-500">{t.demoNote}</p>
        </div>
      </div>
    </div>
  );
}