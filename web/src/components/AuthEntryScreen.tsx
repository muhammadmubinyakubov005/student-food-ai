"use client";

import { FormEvent, useState } from "react";
import { Banknote, Bike, Globe, Mic, ShieldCheck, Utensils } from "lucide-react";
import { CurrencyCode } from "@/lib/currency";
import { Lang } from "@/lib/i18n";
import { getSupabaseBrowser } from "@/lib/supabase";
import { AuthUserProfile } from "@/lib/types";

interface AuthEntryScreenProps {
  lang: Lang;
  currency: CurrencyCode;
  detectedCountry: string;
  onToggleLang: () => void;
  onToggleCurrency: () => void;
  onAuthenticated: (user: AuthUserProfile) => void;
  onNotify: (msg: string) => void;
}

function translateAuthError(raw: string, lang: Lang): string {
  const lower = raw.toLowerCase();
  if (lower.includes("rate limit")) {
    return lang === "uz"
      ? "Email yuborish chegarasiga yetildi. Tayyor akkaunt bilan 'Kirish' tugmasidan foydalaning."
      : "Email rate limit reached. Please sign in with an existing account.";
  }
  if (lower.includes("invalid login credentials")) {
    return lang === "uz"
      ? "Email yoki parol noto'g'ri kiritilgan."
      : "Invalid email or password.";
  }
  if (lower.includes("email not confirmed")) {
    return lang === "uz"
      ? "Elektron pochtangiz hali tasdiqlanmagan."
      : "Email address is not confirmed yet.";
  }
  return raw;
}

export function AuthEntryScreen({
  lang,
  currency,
  detectedCountry,
  onToggleLang,
  onToggleCurrency,
  onAuthenticated,
  onNotify,
}: AuthEntryScreenProps) {
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const perks =
    lang === "uz"
      ? [
          {
            icon: Utensils,
            color: "text-emerald-300 bg-emerald-500/15",
            title: "50–70% arzon kechki taomlar",
            desc: "Universitet atrofidagi yangi, issiq va halol taomlar",
          },
          {
            icon: Bike,
            color: "text-sky-300 bg-sky-500/15",
            title: "Yo'l-yo'lakay kuryerlik",
            desc: "Talaba sifatida o'zingiz ham buyurtma yetkazib daromad toping",
          },
          {
            icon: Mic,
            color: "text-amber-300 bg-amber-500/15",
            title: "Ovozli AI yordamchi",
            desc: "Gapirib taom toping, buyurtma bering va xaritada kuzating",
          },
        ]
      : [
          {
            icon: Utensils,
            color: "text-emerald-300 bg-emerald-500/15",
            title: "50–70% off evening meals",
            desc: "Fresh, hot halal surplus meals right around campus",
          },
          {
            icon: Bike,
            color: "text-sky-300 bg-sky-500/15",
            title: "Earn as a Student Runner",
            desc: "Switch to courier mode anytime on your walk home",
          },
          {
            icon: Mic,
            color: "text-amber-300 bg-amber-500/15",
            title: "Simple Voice AI Assistant",
            desc: "Speak or chat to find meals and track deliveries live",
          },
        ];

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const sb = getSupabaseBrowser();
    if (!sb) {
      setErrorMsg(
        lang === "uz"
          ? "Tizim avtorizatsiya serveri sozlanmagan."
          : "Authentication service is not configured."
      );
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
          setErrorMsg(translateAuthError(error.message, lang));
          return;
        }
        if (data.user) {
          const metaRole = String(data.user.user_metadata?.role ?? "student");
          const safeRole: AuthUserProfile["role"] =
            metaRole === "restaurant" || metaRole === "courier" || metaRole === "admin"
              ? metaRole
              : "student";
          onAuthenticated({
            id: data.user.id,
            email: data.user.email ?? email.trim(),
            fullName: String(data.user.user_metadata?.full_name ?? data.user.email ?? "Talaba"),
            role: safeRole,
            source: "supabase",
          });
          onNotify(
            lang === "uz"
              ? `Xush kelibsiz, ${String(data.user.user_metadata?.full_name ?? data.user.email)}!`
              : `Welcome back!`
          );
        }
      } else {
        const cleanName = fullName.trim() || email.trim().split("@")[0];
        const { data, error } = await sb.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: {
              full_name: cleanName,
              role: "student",
            },
          },
        });
        if (error) {
          setErrorMsg(translateAuthError(error.message, lang));
          return;
        }
        if (data.user) {
          if (data.session) {
            onAuthenticated({
              id: data.user.id,
              email: data.user.email ?? email.trim(),
              fullName: cleanName,
              role: "student",
              source: "supabase",
            });
            onNotify(
              lang === "uz"
                ? "Akkaunt yaratildi va Talaba kabinetingiz ochildi!"
                : "Student account created!"
            );
          } else {
            onNotify(
              lang === "uz"
                ? "Ro'yxatdan o'tildi! Emailingizga yuborilgan havolani tasdiqlang."
                : "Registered! Please confirm the link sent to your email."
            );
            setMode("login");
          }
        }
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative min-h-screen overflow-hidden bg-slate-950 px-4 py-6 text-slate-100">
      <div className="pointer-events-none absolute -top-32 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-emerald-500/15 blur-3xl" />
      <div className="pointer-events-none absolute bottom-0 right-0 h-80 w-80 rounded-full bg-sky-500/10 blur-3xl" />

      <div className="relative mx-auto max-w-4xl">
        {/* Top Bar */}
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-400 to-teal-500 text-slate-950 shadow-lg shadow-emerald-500/20">
              <Utensils className="h-5 w-5" />
            </div>
            <div>
              <div className="text-lg font-bold tracking-tight text-white">Student Food AI</div>
              <div className="text-[11px] text-emerald-300">
                {lang === "uz"
                  ? "Talabalar uchun arzon ovqat va kuryerlik ilovasi"
                  : "Affordable Campus Food & Student Runner App"}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={onToggleCurrency}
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
              <span>{lang === "uz" ? "English" : "O'zbekcha"}</span>
            </button>
          </div>
        </div>

        {/* Clean Student Hero + Auth Card */}
        <div className="grid items-center gap-8 lg:grid-cols-12">
          <div className="space-y-5 lg:col-span-6">
            <div>
              <h1 className="text-3xl font-bold leading-tight text-white sm:text-4xl">
                {lang === "uz"
                  ? "Talabalar uchun arzon va issiq taomlar"
                  : "Affordable hot meals built for students"}
              </h1>
              <p className="mt-2.5 text-sm text-slate-400">
                {lang === "uz"
                  ? "Bitta talaba akkaunti bilan ham chegirmali taom buyurtma qiling, ham bo'sh vaqtingizda kuryerlik qilib daromad toping."
                  : "Order discounted campus meals and earn extra income delivering — all from one student account."}
              </p>
            </div>

            <div className="space-y-3">
              {perks.map((p) => {
                const Icon = p.icon;
                return (
                  <div
                    key={p.title}
                    className="flex items-start gap-3 rounded-2xl border border-slate-800/80 bg-slate-900/50 p-3.5"
                  >
                    <div
                      className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${p.color}`}
                    >
                      <Icon className="h-5 w-5" />
                    </div>
                    <div>
                      <div className="text-sm font-semibold text-white">{p.title}</div>
                      <div className="text-xs text-slate-400">{p.desc}</div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-3xl border border-slate-800 bg-slate-900/85 p-6 shadow-2xl backdrop-blur lg:col-span-6">
            <div className="mb-5 flex gap-2 rounded-xl bg-slate-950 p-1 text-xs">
              <button
                type="button"
                onClick={() => {
                  setMode("login");
                  setErrorMsg(null);
                }}
                className={`flex-1 rounded-lg py-2 font-semibold transition ${
                  mode === "login"
                    ? "bg-emerald-500 text-slate-950"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {lang === "uz" ? "Kirish" : "Sign In"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode("signup");
                  setErrorMsg(null);
                }}
                className={`flex-1 rounded-lg py-2 font-semibold transition ${
                  mode === "signup"
                    ? "bg-emerald-500 text-slate-950"
                    : "text-slate-400 hover:text-slate-200"
                }`}
              >
                {lang === "uz" ? "Ro'yxatdan o'tish" : "Sign Up"}
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5 text-xs">
              {mode === "signup" && (
                <div>
                  <label className="mb-1 block font-medium text-slate-300">
                    {lang === "uz" ? "Ism-familiya" : "Full Name"}
                  </label>
                  <input
                    required
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder={lang === "uz" ? "Masalan: Azizbek Tursunov" : "e.g. Azizbek Tursunov"}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block font-medium text-slate-300">
                  {lang === "uz" ? "Elektron pochta" : "Email address"}
                </label>
                <input
                  required
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="name@gmail.com"
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block font-medium text-slate-300">
                  {lang === "uz" ? "Parol" : "Password"}
                </label>
                <input
                  required
                  type="password"
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  minLength={6}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••"
                  className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
              </div>

              {errorMsg && (
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-rose-300">
                  {errorMsg}
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full rounded-xl bg-emerald-500 py-3 text-sm font-bold text-slate-950 shadow-lg shadow-emerald-500/20 transition hover:bg-emerald-400 disabled:opacity-50"
              >
                {busy
                  ? lang === "uz"
                    ? "Kutilmoqda..."
                    : "Please wait..."
                  : mode === "login"
                  ? lang === "uz"
                    ? "Talaba kabinetiga kirish"
                    : "Sign In as Student"
                  : lang === "uz"
                  ? "Talaba akkaunti yaratish"
                  : "Create Student Account"}
              </button>
            </form>

            <div className="mt-4 flex items-center gap-2 border-t border-slate-800 pt-3.5 text-[11px] text-slate-400">
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-400" />
              <span>
                {lang === "uz"
                  ? "Ma'lumotlaringiz Supabase Auth orqali himoyalangan."
                  : "Protected with Supabase Auth."}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
