"use client";

import { FormEvent, useState } from "react";
import { Banknote, Globe, Store } from "lucide-react";
import { Navbar } from "@/components/Navbar";
import { RestaurantPortal } from "@/components/RestaurantPortal";
import { VoiceSandbox } from "@/components/VoiceSandbox";
import { useMarketplaceState } from "@/hooks/useMarketplaceState";
import { getSupabaseBrowser } from "@/lib/supabase";

export default function StandaloneRestaurantPage() {
  const s = useMarketplaceState();
  const [mode, setMode] = useState<"login" | "signup">("login");
  const [businessName, setBusinessName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleMerchantAuth = async (e: FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const sb = getSupabaseBrowser();
    if (!sb) {
      setErrorMsg("Supabase Auth is not configured.");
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
          return;
        }
        const role = String(data.user?.user_metadata?.role ?? "student");
        if (role !== "restaurant") {
          await sb.auth.signOut();
          setErrorMsg(
            s.lang === "uz"
              ? "Bu sahifa faqat restoran va choyxonalar uchun. Talabalar asosiy sahifadan kiradi."
              : "This portal is restricted to partner restaurants and choyxonas."
          );
          return;
        }
        if (data.user) {
          s.setAuthUser({
            id: data.user.id,
            email: data.user.email ?? email.trim(),
            fullName: String(data.user.user_metadata?.full_name ?? "Hamkor Oshxona"),
            role: "restaurant",
            source: "supabase",
          });
        }
      } else {
        const cleanName = businessName.trim() || email.trim().split("@")[0];
        const { data, error } = await sb.auth.signUp({
          email: email.trim(),
          password,
          options: {
            data: {
              full_name: cleanName,
              role: "restaurant",
            },
          },
        });
        if (error) {
          setErrorMsg(error.message);
          return;
        }
        if (data.user) {
          if (data.session) {
            s.setAuthUser({
              id: data.user.id,
              email: data.user.email ?? email.trim(),
              fullName: cleanName,
              role: "restaurant",
              source: "supabase",
            });
          } else {
            s.showToast(
              s.lang === "uz"
                ? "Ro'yxatdan o'tildi! Emailingizdagi tasdiqlash havolasini bosing."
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

  if (s.authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-xs text-slate-400">
        <span>{s.lang === "uz" ? "Yuklanmoqda..." : "Loading..."}</span>
      </div>
    );
  }

  if (!s.authUser || s.authUser.role !== "restaurant") {
    return (
      <div className="min-h-screen bg-slate-950 px-4 py-8 text-slate-100">
        <div className="mx-auto max-w-md">
          <div className="mb-6 flex items-center justify-end gap-2 text-xs">
            <button
              type="button"
              onClick={s.toggleCurrency}
              className="inline-flex items-center gap-1 rounded-full border border-amber-500/30 bg-amber-500/10 px-3 py-1 font-semibold text-amber-200"
            >
              <Banknote className="h-3.5 w-3.5" />
              <span>{s.currency === "UZS" ? "UZS · so'm" : "USD · $"}</span>
            </button>
            <button
              type="button"
              onClick={s.toggleLang}
              className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-3 py-1 font-semibold text-emerald-200"
            >
              <Globe className="h-3.5 w-3.5" />
              <span>{s.lang === "uz" ? "English" : "O'zbekcha"}</span>
            </button>
          </div>

          <div className="rounded-3xl border border-slate-800 bg-slate-900/90 p-6 shadow-2xl">
            <div className="mb-5 flex items-center gap-3">
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-500/15 text-amber-300">
                <Store className="h-5 w-5" />
              </div>
              <div>
                <h1 className="text-lg font-bold text-white">
                  {s.lang === "uz" ? "Hamkor Restoran / Choyxona" : "Partner Restaurant Portal"}
                </h1>
                <p className="text-xs text-slate-400">
                  {s.lang === "uz"
                    ? "Qolgan taomlarni talabalarga tez va oson soting"
                    : "Sell fresh evening surplus food directly to students"}
                </p>
              </div>
            </div>

            {s.authUser && s.authUser.role !== "restaurant" ? (
              <div className="space-y-3 text-xs">
                <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-rose-300">
                  {s.lang === "uz"
                    ? "Siz talaba sifatida kirgansiz. Restoran paneliga kirish uchun avval hisobdan chiqing."
                    : "Signed in with a different role. Sign out first to access the merchant portal."}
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
              <>
                <div className="mb-4 flex gap-2 rounded-xl bg-slate-950 p-1 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setMode("login");
                      setErrorMsg(null);
                    }}
                    className={`flex-1 rounded-lg py-2 font-semibold ${
                      mode === "login" ? "bg-amber-400 text-slate-950" : "text-slate-400"
                    }`}
                  >
                    {s.lang === "uz" ? "Kirish" : "Sign In"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMode("signup");
                      setErrorMsg(null);
                    }}
                    className={`flex-1 rounded-lg py-2 font-semibold ${
                      mode === "signup" ? "bg-amber-400 text-slate-950" : "text-slate-400"
                    }`}
                  >
                    {s.lang === "uz" ? "Hamkor bo'lish" : "Register"}
                  </button>
                </div>

                <form onSubmit={(e) => void handleMerchantAuth(e)} className="space-y-3 text-xs">
                  {mode === "signup" && (
                    <div>
                      <label className="mb-1 block text-slate-300">
                        {s.lang === "uz" ? "Oshxona / Choyxona nomi" : "Restaurant Name"}
                      </label>
                      <input
                        required
                        value={businessName}
                        onChange={(e) => setBusinessName(e.target.value)}
                        placeholder={s.lang === "uz" ? "Masalan: Central Choyxona" : "e.g. Central Choyxona"}
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white"
                      />
                    </div>
                  )}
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
                      autoComplete={mode === "login" ? "current-password" : "new-password"}
                      minLength={6}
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
                    className="w-full rounded-xl bg-amber-400 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
                  >
                    {busy
                      ? "..."
                      : mode === "login"
                      ? s.lang === "uz"
                        ? "Kabinetga kirish"
                        : "Sign In"
                      : s.lang === "uz"
                      ? "Ro'yxatdan o'tish"
                      : "Create Partner Account"}
                  </button>
                </form>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:px-8">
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

      <VoiceSandbox
        lang={s.lang}
        voiceRole="restaurant"
        lockedRole="restaurant"
        showPriceSim={true}
        voiceInput={s.voiceInput}
        voiceBusy={s.voiceBusy}
        callBusy={s.callBusy}
        smsBusy={s.smsBusy}
        audioEnabled={s.audioEnabled}
        speaking={s.speaking}
        transcript={s.transcript}
        timeShiftMin={s.timeShiftMin}
        phoneNumber={s.phoneNumber}
        onChangePhone={s.setPhoneNumber}
        onChangeInput={s.setVoiceInput}
        onRunVoice={(override) => void s.handleRunVoice(override)}
        onCallPhone={(phone) => void s.handleCallPhone(phone)}
        onSendSms={(phone) => void s.handleSendSms(phone)}
        onClearTranscript={() =>
          s.setTranscript([
            {
              speaker: "ai",
              text:
                s.lang === "uz"
                  ? "Tarix tozalandi. Yangi taom haqida gapiring!"
                  : "Cleared. Announce your next surplus meal!",
            },
          ])
        }
        onToggleAudio={() => {
          if (s.audioEnabled) s.stopAiAudio();
          s.setAudioEnabled((a) => !a);
        }}
        onStopAudio={s.stopAiAudio}
        onChangeTimeShift={s.setTimeShiftMin}
        onNotify={s.showToast}
      />

      <RestaurantPortal
        lang={s.lang}
        currency={s.currency}
        uzsRate={s.uzsRate}
        restaurants={s.restaurants}
        busy={s.publishBusy}
        onPublishManual={(payload) =>
          void s.addBatch({ ...payload, sourceChannel: "merchant_web" })
        }
      />
    </div>
  );
}
