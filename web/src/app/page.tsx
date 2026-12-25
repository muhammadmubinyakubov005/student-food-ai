"use client";

import { ShieldCheck } from "lucide-react";
import { AuthEntryScreen } from "@/components/AuthEntryScreen";
import { CourierPledgeModal } from "@/components/CourierPledgeModal";
import { CourierPortal } from "@/components/CourierPortal";
import { Navbar } from "@/components/Navbar";
import { RestaurantPortal } from "@/components/RestaurantPortal";
import { StudentMarketplace } from "@/components/StudentMarketplace";
import { StudentVerifyModal } from "@/components/StudentVerifyModal";
import { VoiceSandbox } from "@/components/VoiceSandbox";
import { DEFAULT_PROMPTS, useMarketplaceState } from "@/hooks/useMarketplaceState";

export default function StudentFoodAIApp() {
  const s = useMarketplaceState();

  if (s.authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-sm text-slate-400">
        <span>{s.lang === "uz" ? "Yuklanmoqda..." : "Loading..."}</span>
      </div>
    );
  }

  if (!s.authUser) {
    return (
      <>
        {s.toast && (
          <div className="fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border border-emerald-500/40 bg-slate-900/95 px-4 py-3 text-sm font-medium text-emerald-300 shadow-2xl">
            {s.toast}
          </div>
        )}
        <AuthEntryScreen
          lang={s.lang}
          currency={s.currency}
          detectedCountry={s.detectedCountry}
          onToggleLang={s.toggleLang}
          onToggleCurrency={s.toggleCurrency}
          onAuthenticated={(user) => s.setAuthUser(user)}
          onNotify={s.showToast}
        />
      </>
    );
  }

  if (s.authUser.role === "admin") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 px-4 text-slate-100">
        <div className="w-full max-w-sm rounded-3xl border border-slate-800 bg-slate-900 p-6 text-center shadow-2xl">
          <ShieldCheck className="mx-auto mb-3 h-10 w-10 text-amber-300" />
          <h2 className="text-lg font-bold text-white">
            {s.lang === "uz" ? "Administrator akkaunti" : "Administrator Account"}
          </h2>
          <p className="mt-2 text-xs text-slate-400">
            {s.lang === "uz"
              ? "Admin boshqaruv paneli alohida xavfsiz sahifada joylashgan."
              : "The admin control panel is hosted on a separate protected route."}
          </p>
          <div className="mt-5 flex flex-col gap-2">
            <a
              href="/admin"
              className="rounded-xl bg-amber-400 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-300"
            >
              {s.lang === "uz" ? "Admin panelni ochish" : "Open Admin Panel"}
            </a>
            <button
              type="button"
              onClick={() => void s.handleSignOut()}
              className="rounded-xl border border-slate-700 bg-slate-800 py-2 text-xs font-semibold text-slate-300 hover:bg-slate-700"
            >
              {s.lang === "uz" ? "Hisobdan chiqish" : "Sign Out"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const role = s.authUser.role;

  return (
    <div className="mx-auto max-w-7xl px-4 py-5 sm:px-6 lg:px-8">
      {s.toast && (
        <div className="fixed bottom-5 right-5 z-50 max-w-sm rounded-xl border border-emerald-500/40 bg-slate-900/95 px-4 py-3 text-sm font-medium text-emerald-300 shadow-2xl">
          {s.toast}
        </div>
      )}

      <StudentVerifyModal
        lang={s.lang}
        open={s.verifyOpen}
        current={s.verifiedStudent}
        onClose={() => s.setVerifyOpen(false)}
        onVerify={(info) => {
          s.setVerifiedStudent(info);
          s.showToast(
            s.lang === "uz"
              ? `Talaba tasdiqlandi: ${info.fullName}`
              : `Verified student: ${info.fullName}`
          );
        }}
      />

      <CourierPledgeModal
        lang={s.lang}
        open={s.pledgeOpen}
        alreadyAccepted={s.courier.agreementAccepted}
        onClose={() => s.setPledgeOpen(false)}
        onAccept={() => void s.handleAcceptPledge()}
      />

      <Navbar
        lang={s.lang}
        currency={s.currency}
        detectedCountry={s.detectedCountry}
        authUser={s.authUser}
        verifiedStudentName={s.verifiedStudent?.fullName ?? null}
        onToggleLang={s.toggleLang}
        onToggleCurrency={s.toggleCurrency}
        onOpenVerify={() => s.setVerifyOpen(true)}
        onSignOut={() => void s.handleSignOut()}
      />

      <VoiceSandbox
        lang={s.lang}
        voiceRole={role}
        lockedRole={role}
        showPriceSim={role === "restaurant"}
        voiceInput={s.voiceInput}
        voiceBusy={s.voiceBusy}
        callBusy={s.callBusy}
        smsBusy={s.smsBusy}
        audioEnabled={s.audioEnabled}
        speaking={s.speaking}
        voiceEngineLabel={s.voiceEngineLabel}
        wsConnected={s.wsConnected}
        transcript={s.transcript}
        timeShiftMin={s.timeShiftMin}
        phoneNumber={s.phoneNumber}
        onChangePhone={s.setPhoneNumber}
        onChangeRole={(r) => {
          s.setVoiceRole(r);
          s.setVoiceInput(DEFAULT_PROMPTS[s.lang][r]);
        }}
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
                  ? "Tarix tozalandi. Savolingizni yozing yoki gapiring!"
                  : "Transcript cleared. Ask or speak your next command!",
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

      {role === "student" && (
        <StudentMarketplace
          batches={s.pricedBatches}
          couriers={s.couriers}
          orders={s.orders}
          lang={s.lang}
          currency={s.currency}
          uzsRate={s.uzsRate}
          ownContainer={s.ownContainer}
          courierOnline={s.courier.isOnline}
          smsBusyOrderId={s.smsBusyOrderId}
          onToggleContainer={s.setOwnContainer}
          onReserve={(id, mode) => void s.handleReserve(id, mode)}
          onSendOrderPinSms={(order) => void s.handleSendOrderPinSms(order)}
        />
      )}

      {role === "restaurant" && (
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
      )}

      {role === "courier" && (
        <CourierPortal
          lang={s.lang}
          currency={s.currency}
          uzsRate={s.uzsRate}
          courier={s.courier}
          couriers={s.couriers}
          orders={s.orders}
          onOpenPledge={() => s.setPledgeOpen(true)}
          onToggleOnline={() => void s.handleToggleOnline()}
          onPickupQr={(orderId) => void s.handlePickupQr(orderId)}
          onVerifyPin={(order, pin) => void s.handleVerifyPin(order, pin)}
          onFlagPinIssue={(order) => void s.handleFlagPinIssue(order)}
        />
      )}
    </div>
  );
}
