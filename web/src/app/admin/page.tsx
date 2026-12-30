"use client";

import { FormEvent, useState } from "react";
import { Lock, ShieldCheck } from "lucide-react";
import { AdminDashboard } from "@/components/AdminDashboard";
import { Navbar } from "@/components/Navbar";
import { useMarketplaceState } from "@/hooks/useMarketplaceState";
import { fetchAuthenticatedMe } from "@/lib/api";
import { getSupabaseBrowser } from "@/lib/supabase";

export default function StandaloneAdminPage() {
  const s = useMarketplaceState();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleAdminLogin = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const sb = getSupabaseBrowser();
    if (!sb) {
      setErrorMsg("Supabase Auth is not configured.");
      return;
    }
    setBusy(true);
    try {
      const { data, error } = await sb.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (error) {
        setErrorMsg(error.message);
        return;
      }
      // Always verify authoritative admin role from server DB (public.users.role),
      // never from user_metadata.role.
      const me = await fetchAuthenticatedMe();
      if (!me.ok || !me.data || me.data.role !== "admin" || !me.data.isActive) {
        await sb.auth.signOut();
        setErrorMsg(
          s.lang === "uz"
            ? "Bu bo'lim faqat administratorlar uchun. Oddiy foydalanuvchilar asosiy sahifadan kiradi."
            : "This portal is restricted to administrators."
        );
        return;
      }
      if (data.user) {
        s.setAuthUser({
          id: data.user.id,
          email: me.data.email || data.user.email || email.trim(),
          fullName: me.data.fullName || "Admin",
          role: "admin",
          source: "supabase",
        });
      }
    } finally {
      setBusy(false);
    }
  };

  if (s.authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-xs text-slate-400">
        <span>{s.lang === "uz" ? "Yuklanmoqda..." : "Loading..."}</span>
      </div>
    );
  }

  if (!s.authUser || s.authUser.role !== "admin") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 px-4 text-slate-100">
        <div className="w-full max-w-sm rounded-3xl border border-slate-800 bg-slate-900/90 p-6 shadow-2xl">
          <div className="mb-4 flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300">
              <ShieldCheck className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-base font-bold text-white">Student Food AI · Admin</h1>
              <p className="text-[11px] text-slate-400">
                {s.lang === "uz" ? "Faqat boshqaruvchilar uchun alohida kirish" : "Restricted administrator access"}
              </p>
            </div>
          </div>

          {s.authUser && s.authUser.role !== "admin" ? (
            <div className="space-y-3 text-xs">
              <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-rose-300">
                {s.lang === "uz"
                  ? `Siz hozir ${s.authUser.role.toUpperCase()} sifatida kirgansiz. Admin bo'limiga kirish taqiqlangan.`
                  : `Signed in as ${s.authUser.role.toUpperCase()}. Admin access denied.`}
              </div>
              <button
                type="button"
                onClick={() => void s.handleSignOut()}
                className="w-full rounded-xl bg-slate-800 py-2.5 font-semibold text-white hover:bg-slate-700"
              >
                {s.lang === "uz" ? "Hisobdan chiqish" : "Sign Out"}
              </button>
            </div>
          ) : (
            <form onSubmit={(e) => void handleAdminLogin(e)} className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block text-slate-300">Email</label>
                <input
                  required
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-300">
                  {s.lang === "uz" ? "Parol" : "Password"}
                </label>
                <input
                  required
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
                />
              </div>
              {errorMsg && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">
                  {errorMsg}
                </div>
              )}
              <button
                type="submit"
                disabled={busy}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-amber-400 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
              >
                <Lock className="h-4 w-4" />
                <span>{busy ? "..." : s.lang === "uz" ? "Admin panelga kirish" : "Sign In"}</span>
              </button>
            </form>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-6 lg:px-8">
      {s.toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border border-emerald-500/40 bg-slate-900/95 px-4 py-3 text-sm font-medium text-emerald-300 shadow-2xl">
          {s.toast}
        </div>
      )}

      <Navbar
        lang={s.lang}
        currency={s.currency}
        detectedCountry={s.detectedCountry}
        authUser={s.authUser}
        onToggleLang={s.toggleLang}
        onToggleCurrency={s.toggleCurrency}
        onSignOut={() => void s.handleSignOut()}
      />

      <AdminDashboard
        lang={s.lang}
        currency={s.currency}
        uzsRate={s.uzsRate}
        impact={s.impact}
        restaurants={s.restaurants}
        studentApplications={s.studentApplications}
        orders={s.orders}
        payments={s.payments}
        weeklyPayouts={s.weeklyPayouts}
        disputes={s.disputes}
        voiceLogs={s.voiceLogs}
        auditLogs={s.auditLogs}
        resetBusy={s.resetBusy}
        paymentActionBusy={s.paymentActionBusy}
        onConfirmManualPayment={(orderId, note) => s.handleConfirmManualPayment(orderId, note)}
        onRejectManualPayment={(orderId, reason) => s.handleRejectManualPayment(orderId, reason)}
        onRefreshState={() => void s.refreshRemoteState()}
        onResolveDispute={(id, decision) => void s.handleResolveDispute(id, decision)}
        onUpdateRestaurantStatus={(id, status) => void s.handleUpdateRestaurantStatus(id, status)}
        onUpdateCommission={(id, rate) => void s.handleUpdateCommission(id, rate)}
        onVerifyStudentApp={(id, status) => void s.handleVerifyStudentApp(id, status)}
        onRefundOrder={(orderId) => void s.handleRefundOrder(orderId)}
        onRunSundayPayout={() => void s.handleRunSundayPayout()}
        onTestPayme={(code) => void s.handleTestPayme(code)}
        onTestClick={(code) => void s.handleTestClick(code)}
        onResetDemo={() => void s.handleResetDemo()}
      />
    </div>
  );
}
