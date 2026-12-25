"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  MessageSquare,
  Mic,
  PhoneCall,
  PhoneOutgoing,
  Square,
  Trash2,
  TrendingDown,
  Volume2,
  VolumeX,
} from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";
import { VoiceRole, VoiceTranscriptEntry } from "@/lib/types";

interface VoiceSandboxProps {
  lang: Lang;
  voiceRole: VoiceRole;
  lockedRole?: VoiceRole;
  showPriceSim?: boolean;
  voiceInput: string;
  voiceBusy: boolean;
  callBusy: boolean;
  smsBusy: boolean;
  audioEnabled: boolean;
  speaking: boolean;
  voiceEngineLabel: string;
  wsConnected: boolean;
  transcript: VoiceTranscriptEntry[];
  timeShiftMin: number;
  phoneNumber: string;
  onChangePhone: (phone: string) => void;
  onChangeRole: (role: VoiceRole) => void;
  onChangeInput: (val: string) => void;
  onRunVoice: (overridePrompt?: string) => void;
  onCallPhone: (phone: string) => void;
  onSendSms: (phone: string) => void;
  onClearTranscript: () => void;
  onToggleAudio: () => void;
  onStopAudio: () => void;
  onChangeTimeShift: (mins: number) => void;
  onNotify: (msg: string) => void;
}

interface SpeechRecognitionResultEventLike {
  results: ArrayLike<ArrayLike<{ transcript: string }>>;
}

interface SpeechRecognitionLike {
  lang: string;
  onresult: ((ev: SpeechRecognitionResultEventLike) => void) | null;
  start: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;
type SandboxTab = "ai" | "twilio" | "pricing";

const ROLE_OPTIONS: VoiceRole[] = ["restaurant", "student", "courier", "safety_check"];

const QUICK_PRESETS: Record<Lang, Record<VoiceRole, Array<{ label: string; prompt: string }>>> = {
  en: {
    restaurant: [
      {
        label: "10x Plov (50m)",
        prompt: "We have 10 portions of hot Samarkand plov left, halal, closing in 50 minutes.",
      },
      {
        label: "6x Bakery Box",
        prompt: "List 6 mystery bakery boxes closing in 40 minutes, original price 5 dollars.",
      },
    ],
    student: [
      {
        label: "Hot halal < $3",
        prompt: "What hot halal meal is available under $3?",
      },
      {
        label: "Book cheapest",
        prompt: "Book the cheapest halal meal under $3 for self pickup with my own container.",
      },
    ],
    courier: [
      {
        label: "Accept SF-101",
        prompt: "Accept the batch order SF-101 for Dorm #3.",
      },
      {
        label: "Verify PIN 4829",
        prompt: "Verify delivery PIN 4829 for SF-101.",
      },
    ],
    safety_check: [
      {
        label: "Missing PIN SF-101",
        prompt: "Buyer is not opening door or giving PIN for SF-101.",
      },
      {
        label: "15m delay check",
        prompt: "Courier is delayed 15 minutes on SF-101, run a safety check.",
      },
    ],
  },
  uz: {
    restaurant: [
      {
        label: "10 ta palov (50 daq)",
        prompt: "Bizda 10 porsiya issiq Samarqand palovi qoldi, halol, 50 daqiqada yopilamiz.",
      },
      {
        label: "6 ta pishiriq quti",
        prompt: "6 ta pishiriq qutisi qoldi, 40 daqiqada yopilamiz, asl narxi 5 dollar.",
      },
    ],
    student: [
      {
        label: "35 000 so'mgacha",
        prompt: "35 000 so'mgacha qanday issiq halol ovqat bor?",
      },
      {
        label: "Eng arzonini band qil",
        prompt: "35 000 so'mgacha eng arzon halol ovqatni o'z idishim bilan olib ketishga band qil.",
      },
    ],
    courier: [
      {
        label: "SF-101 ni qabul qil",
        prompt: "3-yotoqxona uchun SF-101 buyurtmasini qabul qilaman.",
      },
      {
        label: "PIN 4829 tekshir",
        prompt: "SF-101 uchun 4829 PIN kodini tasdiqlang.",
      },
    ],
    safety_check: [
      {
        label: "PIN bermayapti",
        prompt: "SF-101 buyurtmasida xaridor eshikni ochmayapti va PIN bermayapti.",
      },
      {
        label: "15 daqiqa kechikish",
        prompt: "SF-101 yetkazish 15 daqiqaga kechikyapti, xavfsizlik tekshiruvini boshlang.",
      },
    ],
  },
};

export function VoiceSandbox({
  lang,
  voiceRole,
  lockedRole,
  showPriceSim = true,
  voiceInput,
  voiceBusy,
  callBusy,
  smsBusy,
  audioEnabled,
  speaking,
  voiceEngineLabel,
  wsConnected,
  transcript,
  timeShiftMin,
  phoneNumber,
  onChangePhone,
  onChangeRole,
  onChangeInput,
  onRunVoice,
  onCallPhone,
  onSendSms,
  onClearTranscript,
  onToggleAudio,
  onStopAudio,
  onChangeTimeShift,
  onNotify,
}: VoiceSandboxProps) {
  const t = I18N[lang];
  const [expanded, setExpanded] = useState(false);
  const [activeTab, setActiveTab] = useState<SandboxTab>("ai");
  const [micActive, setMicActive] = useState(false);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (expanded && activeTab === "ai") {
      transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [transcript, expanded, activeTab]);

  const handleMic = () => {
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const SR = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!SR) {
      onNotify(
        lang === "uz"
          ? "Mikrofon Chrome/Edge brauzerida ishlaydi — yoki matn yozing."
          : "Microphone speech recognition works in Chrome/Edge — or type your command."
      );
      return;
    }
    try {
      const rec = new SR();
      rec.lang = lang === "uz" ? "uz-UZ" : "en-US";
      setMicActive(true);
      rec.onresult = (ev: SpeechRecognitionResultEventLike) => {
        setMicActive(false);
        const spoken = ev.results[0]?.[0]?.transcript ?? "";
        if (spoken) {
          onChangeInput(spoken);
          onNotify(`Heard: "${spoken}"`);
        }
      };
      rec.start();
      onNotify(lang === "uz" ? "Tinglayapman... gapiring!" : "Listening... speak your command now!");
    } catch {
      setMicActive(false);
    }
  };

  const activeRole = lockedRole ?? voiceRole;
  const tabItems: Array<{ id: SandboxTab; label: string; icon: typeof Mic }> = [
    { id: "ai", label: t.voicePanel.tabBrowserAi, icon: Mic },
    { id: "twilio", label: t.voicePanel.tabTwilioPhone, icon: PhoneOutgoing },
    ...(showPriceSim
      ? [{ id: "pricing" as SandboxTab, label: t.voicePanel.tabPriceSim, icon: TrendingDown }]
      : []),
  ];

  return (
    <section className="mb-6 rounded-2xl border border-emerald-500/30 bg-gradient-to-br from-slate-900 to-emerald-950/25 p-4 sm:p-5">
      {/* Compact Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-400">
            <PhoneCall className="h-5 w-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-white sm:text-base">{t.voiceTitle}</h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                  wsConnected
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "bg-slate-800 text-slate-400"
                }`}
              >
                {wsConnected ? t.liveSyncOn : t.restMode}
              </span>
              <span className="rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 text-[10px] font-semibold text-sky-300">
                {voiceEngineLabel}
              </span>
            </div>
            <p className="text-xs text-slate-400">{t.voiceSub}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {speaking && (
            <button
              type="button"
              onClick={onStopAudio}
              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/50 bg-amber-500/20 px-2.5 py-1 text-xs font-semibold text-amber-300 hover:bg-amber-500/30"
            >
              <Square className="h-3 w-3 fill-amber-300" />
              {lang === "uz" ? "To'xtatish" : "Stop"}
            </button>
          )}
          <button
            type="button"
            onClick={onToggleAudio}
            title="Toggle spoken AI audio"
            className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium ${
              audioEnabled
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-slate-700 bg-slate-800 text-slate-400"
            }`}
          >
            {audioEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            {audioEnabled ? t.audioOn : t.muted}
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" /> {t.voicePanel.collapseBtn}
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" /> {t.voicePanel.expandBtn}
              </>
            )}
          </button>
        </div>
      </div>

      {expanded && (
        <div className="mt-4 space-y-4">
          {/* Clean 3-tab Switcher */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
            <div className="flex flex-wrap gap-1.5">
              {tabItems.map(({ id, label, icon: Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActiveTab(id)}
                  className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition ${
                    activeTab === id
                      ? "bg-emerald-500 text-slate-950"
                      : "bg-slate-800/80 text-slate-300 hover:bg-slate-700"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {label}
                </button>
              ))}
            </div>

            {activeTab !== "pricing" && !lockedRole && (
              <div className="flex flex-wrap items-center gap-1.5">
                {ROLE_OPTIONS.map((r) => (
                  <button
                    key={r}
                    type="button"
                    onClick={() => onChangeRole(r)}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                      activeRole === r
                        ? "border border-sky-400/50 bg-sky-500/20 text-sky-200"
                        : "bg-slate-950/60 text-slate-400 hover:text-slate-200"
                    }`}
                  >
                    {t.roles[r]}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* TAB 1: Browser Voice AI */}
          {activeTab === "ai" && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="text-slate-400">{t.quickPresetsLabel}</span>
                {QUICK_PRESETS[lang][activeRole].map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    disabled={voiceBusy}
                    onClick={() => {
                      onChangeInput(preset.prompt);
                      onRunVoice(preset.prompt);
                    }}
                    className="rounded-full border border-slate-700 bg-slate-800/80 px-2.5 py-0.5 text-slate-200 hover:border-emerald-500/50 hover:text-emerald-300 disabled:opacity-50"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap gap-2">
                <input
                  value={voiceInput}
                  onChange={(e) => onChangeInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !voiceBusy) {
                      e.preventDefault();
                      onRunVoice();
                    }
                  }}
                  placeholder={t.promptPlaceholder}
                  className="min-w-[220px] flex-1 rounded-xl border border-slate-700 bg-slate-950/80 px-4 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={handleMic}
                  className={`rounded-xl border px-3.5 py-2.5 text-sm font-semibold ${
                    micActive
                      ? "border-rose-500/50 bg-rose-500/20 text-rose-300"
                      : "border-sky-500/40 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25"
                  }`}
                >
                  {t.micBtn}
                </button>
                <button
                  type="button"
                  onClick={() => onRunVoice()}
                  disabled={voiceBusy}
                  className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Mic className="h-4 w-4" />
                  {voiceBusy ? t.runningVoice : t.runVoice}
                </button>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                <div className="max-h-36 space-y-2 overflow-y-auto text-xs">
                  {transcript.map((item, idx) => (
                    <div
                      key={idx}
                      className={
                        item.speaker === "tool"
                          ? "font-mono text-amber-300"
                          : item.speaker === "caller"
                          ? "text-sky-300"
                          : "text-emerald-300"
                      }
                    >
                      <span className="font-semibold uppercase">{item.speaker}:</span> {item.text}
                    </div>
                  ))}
                  <div ref={transcriptEndRef} />
                </div>
                {transcript.length > 1 && (
                  <div className="mt-2 flex justify-end border-t border-slate-800/80 pt-2">
                    <button
                      type="button"
                      onClick={onClearTranscript}
                      className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200"
                    >
                      <Trash2 className="h-3 w-3" /> {t.clearLog}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: Twilio Phone & SMS */}
          {activeTab === "twilio" && (
            <div className="rounded-xl border border-sky-500/30 bg-sky-500/10 p-4">
              <div className="flex flex-wrap items-center gap-2.5">
                <PhoneOutgoing className="h-4 w-4 text-sky-300" />
                <span className="text-xs font-medium text-sky-200">{t.callBarLabel}</span>
                <input
                  value={phoneNumber}
                  onChange={(e) => onChangePhone(e.target.value)}
                  placeholder="+998200127556"
                  className="w-48 rounded-lg border border-sky-500/30 bg-slate-950/90 px-3 py-2 font-mono text-xs text-white focus:border-sky-400 focus:outline-none"
                />
                <button
                  type="button"
                  disabled={callBusy || !phoneNumber.trim()}
                  onClick={() => onCallPhone(phoneNumber.trim())}
                  className="rounded-lg bg-sky-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
                >
                  {callBusy ? t.dialing : t.callNow}
                </button>
                <button
                  type="button"
                  disabled={smsBusy || !phoneNumber.trim()}
                  onClick={() => onSendSms(phoneNumber.trim())}
                  className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3.5 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                >
                  <MessageSquare className="h-3.5 w-3.5" />
                  {smsBusy ? t.sendingSms : t.sendSmsPinBtn}
                </button>
              </div>
              <p className="mt-2.5 text-xs text-slate-300">
                <strong className="text-sky-300">{t.roles[voiceRole]}</strong> · {t.callRoleHint}
              </p>
              <p className="mt-1 text-[11px] text-slate-400">{t.trialHint}</p>
            </div>
          )}

          {/* TAB 3: Dynamic Pricing Simulator */}
          {activeTab === "pricing" && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4">
              <div className="mb-1 flex items-center gap-1.5 text-sm font-semibold text-emerald-400">
                <TrendingDown className="h-4 w-4" /> {t.priceSimTitle}
              </div>
              <p className="text-xs text-slate-400">
                {t.priceSimSub} (<code className="text-slate-300">P_min</code>).
              </p>
              <div className="mt-4">
                <div className="mb-1.5 flex justify-between text-xs text-slate-300">
                  <span>{t.priceSimNow}</span>
                  <span className="font-semibold text-emerald-400">+{timeShiftMin} min</span>
                  <span>+90 min</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={90}
                  step={5}
                  value={timeShiftMin}
                  onChange={(e) => onChangeTimeShift(Number(e.target.value))}
                  className="w-full accent-emerald-500"
                />
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}