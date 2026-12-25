"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  MessageSquare,
  Mic,
  PhoneOutgoing,
  Send,
  Square,
  Trash2,
  TrendingDown,
  Volume2,
  VolumeX,
} from "lucide-react";
import { Lang } from "@/lib/i18n";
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
  voiceEngineLabel?: string;
  wsConnected?: boolean;
  transcript: VoiceTranscriptEntry[];
  timeShiftMin: number;
  phoneNumber: string;
  onChangePhone: (phone: string) => void;
  onChangeRole?: (role: VoiceRole) => void;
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
        label: "Hot halal under $3",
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
        label: "Missing PIN",
        prompt: "Buyer is not opening door or giving PIN for SF-101.",
      },
      {
        label: "15m delay",
        prompt: "Courier is delayed 15 minutes on SF-101.",
      },
    ],
  },
  uz: {
    restaurant: [
      {
        label: "10 ta palov",
        prompt: "Bizda 10 porsiya issiq Samarqand palovi qoldi, halol, 50 daqiqada yopilamiz.",
      },
      {
        label: "6 ta pishiriq",
        prompt: "6 ta pishiriq qutisi qoldi, 40 daqiqada yopilamiz, asl narxi 60 000 so'm.",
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
        label: "SF-101 ni olish",
        prompt: "3-yotoqxona uchun SF-101 buyurtmasini qabul qilaman.",
      },
      {
        label: "PIN 4829",
        prompt: "SF-101 uchun 4829 PIN kodini tasdiqlang.",
      },
    ],
    safety_check: [
      {
        label: "PIN bermayapti",
        prompt: "SF-101 buyurtmasida xaridor PIN bermayapti.",
      },
      {
        label: "Kechikish",
        prompt: "SF-101 yetkazish kechikyapti.",
      },
    ],
  },
};

export function VoiceSandbox({
  lang,
  voiceRole,
  lockedRole,
  showPriceSim = false,
  voiceInput,
  voiceBusy,
  callBusy,
  smsBusy,
  audioEnabled,
  speaking,
  transcript,
  timeShiftMin,
  phoneNumber,
  onChangePhone,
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
  const [expanded, setExpanded] = useState(false);
  const [showPhone, setShowPhone] = useState(false);
  const [showSim, setShowSim] = useState(false);
  const [micActive, setMicActive] = useState(false);
  const transcriptEndRef = useRef<HTMLDivElement | null>(null);

  const activeRole = lockedRole ?? voiceRole;
  const chatMessages = transcript.filter((item) => item.speaker !== "tool");

  useEffect(() => {
    if (expanded) {
      transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [chatMessages.length, expanded]);

  const handleMic = () => {
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const SR = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!SR) {
      onNotify(
        lang === "uz"
          ? "Mikrofon Chrome/Edge da ishlaydi — yoki matn yozing."
          : "Microphone works in Chrome/Edge — or type your message."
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
          onRunVoice(spoken);
        }
      };
      rec.start();
      onNotify(lang === "uz" ? "Tinglayapman, gapiring..." : "Listening...");
    } catch {
      setMicActive(false);
    }
  };

  return (
    <section className="mb-5 rounded-2xl border border-emerald-500/25 bg-slate-900/80 p-3.5 sm:p-4">
      {/* Minimal 1-row Header */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-emerald-500/15 text-emerald-400">
            <Mic className="h-4 w-4" />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-white">
              <span>{lang === "uz" ? "Ovozli Yordamchi" : "Voice Assistant"}</span>
            </h2>
            <p className="truncate text-[11px] text-slate-400">
              <span>
                {lang === "uz" ? "Savol bering yoki gapiring" : "Ask a question or speak"}
              </span>
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
        >
          <span>
            {expanded
              ? lang === "uz"
                ? "Yopish"
                : "Hide"
              : lang === "uz"
              ? "Ochish"
              : "Open"}
          </span>
          {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>
      </div>

      {/* Simple Chat Body */}
      {expanded && (
        <div className="mt-3.5 space-y-3 border-t border-slate-800 pt-3.5">
          {/* Clean Chat Bubbles */}
          <div className="max-h-48 space-y-2 overflow-y-auto rounded-xl bg-slate-950/60 p-3">
            {chatMessages.map((item, idx) => (
              <div
                key={idx}
                className={`flex ${item.speaker === "caller" ? "justify-end" : "justify-start"}`}
              >
                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-xs leading-relaxed ${
                    item.speaker === "caller"
                      ? "rounded-br-sm bg-emerald-500 text-slate-950 font-medium"
                      : "rounded-bl-sm bg-slate-800 text-slate-100"
                  }`}
                >
                  {item.text}
                </div>
              </div>
            ))}
            <div ref={transcriptEndRef} />
          </div>

          {/* 2 Quick Suggestion Chips */}
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            {QUICK_PRESETS[lang][activeRole].map((preset) => (
              <button
                key={preset.label}
                type="button"
                disabled={voiceBusy}
                onClick={() => {
                  onChangeInput(preset.prompt);
                  onRunVoice(preset.prompt);
                }}
                className="rounded-full border border-slate-700 bg-slate-800/80 px-3 py-1 text-slate-200 hover:border-emerald-500/50 hover:text-emerald-300 disabled:opacity-50"
              >
                {preset.label}
              </button>
            ))}
          </div>

          {/* Single Compact Input Bar */}
          <div className="flex items-center gap-2">
            <input
              value={voiceInput}
              onChange={(e) => onChangeInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !voiceBusy) {
                  e.preventDefault();
                  onRunVoice();
                }
              }}
              placeholder={
                lang === "uz" ? "Savol yozing..." : "Type a message..."
              }
              className="min-w-0 flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={handleMic}
              aria-label="Microphone"
              className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
                micActive
                  ? "border-rose-500/60 bg-rose-500/20 text-rose-300"
                  : "border-sky-500/40 bg-sky-500/15 text-sky-300 hover:bg-sky-500/25"
              }`}
            >
              <Mic className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => onRunVoice()}
              disabled={voiceBusy}
              aria-label="Send"
              className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl bg-emerald-500 px-3.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">
                {voiceBusy ? "..." : lang === "uz" ? "Yuborish" : "Send"}
              </span>
            </button>
          </div>

          {/* Subtle Bottom Controls Row */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onToggleAudio}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-slate-800 hover:text-slate-200"
              >
                {audioEnabled ? (
                  <Volume2 className="h-3.5 w-3.5 text-emerald-400" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5 text-slate-500" />
                )}
                <span>
                  {audioEnabled
                    ? lang === "uz"
                      ? "Ovoz"
                      : "Audio"
                    : lang === "uz"
                    ? "Ovozsiz"
                    : "Muted"}
                </span>
              </button>
              {speaking && (
                <button
                  type="button"
                  onClick={onStopAudio}
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-500/15 px-2 py-1 text-amber-300"
                >
                  <Square className="h-3 w-3 fill-amber-300" />
                  <span>{lang === "uz" ? "To'xtatish" : "Stop"}</span>
                </button>
              )}
              {chatMessages.length > 1 && (
                <button
                  type="button"
                  onClick={onClearTranscript}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 hover:bg-slate-800 hover:text-slate-200"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>{lang === "uz" ? "Tozalash" : "Clear"}</span>
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowPhone((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-sky-300 hover:bg-slate-800"
              >
                <PhoneOutgoing className="h-3 w-3" />
                <span>{lang === "uz" ? "Telefon orqali" : "Phone call"}</span>
              </button>
              {showPriceSim && (
                <button
                  type="button"
                  onClick={() => setShowSim((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-emerald-300 hover:bg-slate-800"
                >
                  <TrendingDown className="h-3 w-3" />
                  <span>{lang === "uz" ? "Narx taymeri" : "Price timer"}</span>
                </button>
              )}
            </div>
          </div>

          {/* Collapsible Phone / SMS */}
          {showPhone && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <input
                value={phoneNumber}
                onChange={(e) => onChangePhone(e.target.value)}
                placeholder="+998901234567"
                className="min-w-[160px] flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-xs text-white focus:border-sky-500 focus:outline-none"
              />
              <button
                type="button"
                disabled={callBusy || !phoneNumber.trim()}
                onClick={() => onCallPhone(phoneNumber.trim())}
                className="rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
              >
                {callBusy
                  ? "..."
                  : lang === "uz"
                  ? "Qo'ng'iroq"
                  : "Call"}
              </button>
              <button
                type="button"
                disabled={smsBusy || !phoneNumber.trim()}
                onClick={() => onSendSms(phoneNumber.trim())}
                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                <MessageSquare className="h-3.5 w-3.5" />
                <span>{smsBusy ? "..." : "SMS PIN"}</span>
              </button>
            </div>
          )}

          {/* Optional Merchant Price Simulator */}
          {showPriceSim && showSim && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <div className="mb-1.5 flex justify-between text-xs text-slate-300">
                <span>{lang === "uz" ? "Vaqt simulyatsiyasi" : "Time simulation"}</span>
                <span className="font-semibold text-emerald-400">+{timeShiftMin} min</span>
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
          )}
        </div>
      )}
    </section>
  );
}
