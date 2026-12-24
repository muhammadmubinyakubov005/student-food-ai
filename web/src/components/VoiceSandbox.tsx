"use client";

import { useState } from "react";
import { Mic, PhoneCall, PhoneOutgoing, TrendingDown, Volume2, VolumeX } from "lucide-react";
import { VoiceRole, VoiceTranscriptEntry } from "@/lib/types";

interface VoiceSandboxProps {
  voiceRole: VoiceRole;
  voiceInput: string;
  voiceBusy: boolean;
  callBusy: boolean;
  audioEnabled: boolean;
  wsConnected: boolean;
  transcript: VoiceTranscriptEntry[];
  timeShiftMin: number;
  onChangeRole: (role: VoiceRole) => void;
  onChangeInput: (val: string) => void;
  onRunVoice: () => void;
  onCallPhone: (phone: string) => void;
  onToggleAudio: () => void;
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

const ROLE_OPTIONS: VoiceRole[] = ["restaurant", "student", "courier", "safety_check"];

export function VoiceSandbox({
  voiceRole,
  voiceInput,
  voiceBusy,
  callBusy,
  audioEnabled,
  wsConnected,
  transcript,
  timeShiftMin,
  onChangeRole,
  onChangeInput,
  onRunVoice,
  onCallPhone,
  onToggleAudio,
  onChangeTimeShift,
  onNotify,
}: VoiceSandboxProps) {
  const [phoneNumber, setPhoneNumber] = useState("+998200127556");

  const handleMic = () => {
    const win = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const SR = win.SpeechRecognition ?? win.webkitSpeechRecognition;
    if (!SR) {
      onNotify("Microphone speech recognition works in Chrome/Edge — or type your command.");
      return;
    }
    const rec = new SR();
    rec.lang = "en-US";
    rec.onresult = (ev: SpeechRecognitionResultEventLike) => {
      const spoken = ev.results[0]?.[0]?.transcript ?? "";
      if (spoken) {
        onChangeInput(spoken);
        onNotify(`Heard: "${spoken}"`);
      }
    };
    rec.start();
    onNotify("Listening... speak your command now!");
  };

  return (
    <section className="mb-6 rounded-2xl border border-emerald-500/30 bg-gradient-to-br from-slate-900 to-emerald-950/30 p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-500/20 text-emerald-400">
            <PhoneCall className="h-5 w-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-white">
                Live Voice AI Sandbox (Twilio + Gemini)
              </h2>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                  wsConnected
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "bg-slate-800 text-slate-400"
                }`}
              >
                {wsConnected ? "LIVE SYNC ON" : "REST MODE"}
              </span>
            </div>
            <p className="text-xs text-slate-400">
              Speak in browser OR trigger a real Twilio phone call from{" "}
              <span className="font-mono text-emerald-300">+1 737-250-8034</span> to your phone!
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {ROLE_OPTIONS.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => onChangeRole(r)}
              className={`rounded-lg px-2.5 py-1 text-xs font-medium capitalize transition ${
                voiceRole === r
                  ? "bg-emerald-500 text-slate-950"
                  : "bg-slate-800 text-slate-300 hover:bg-slate-700"
              }`}
            >
              {r.replace("_", " ")}
            </button>
          ))}
          <button
            type="button"
            onClick={onToggleAudio}
            title="Toggle spoken AI audio"
            className={`ml-1 inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-medium ${
              audioEnabled
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-slate-700 bg-slate-800 text-slate-400"
            }`}
          >
            {audioEnabled ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5" />}
            {audioEnabled ? "Audio On" : "Muted"}
          </button>
        </div>
      </div>

      {/* Live Outbound Phone Call Bar */}
      <div className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border border-sky-500/30 bg-sky-500/10 p-3">
        <PhoneOutgoing className="h-4 w-4 text-sky-300" />
        <span className="text-xs font-medium text-sky-200">Call My Phone Live:</span>
        <input
          value={phoneNumber}
          onChange={(e) => setPhoneNumber(e.target.value)}
          placeholder="+998200127556"
          className="w-44 rounded-lg border border-sky-500/30 bg-slate-950/90 px-3 py-1.5 font-mono text-xs text-white focus:border-sky-400 focus:outline-none"
        />
        <button
          type="button"
          disabled={callBusy || !phoneNumber.trim()}
          onClick={() => onCallPhone(phoneNumber.trim())}
          className="rounded-lg bg-sky-500 px-3.5 py-1.5 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
        >
          {callBusy ? "Dialing..." : "Call Now"}
        </button>
        <span className="text-[11px] text-slate-300">
          Role: <strong className="capitalize text-sky-300">{voiceRole.replace("_", " ")}</strong> · Instant marketplace update on live call
        </span>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <div className="flex flex-wrap gap-2">
            <input
              value={voiceInput}
              onChange={(e) => onChangeInput(e.target.value)}
              placeholder="Speak or type what the caller says..."
              className="min-w-[220px] flex-1 rounded-xl border border-slate-700 bg-slate-950/80 px-4 py-2.5 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
            />
            <button
              type="button"
              onClick={handleMic}
              className="rounded-xl border border-sky-500/40 bg-sky-500/15 px-3.5 py-2.5 text-sm font-semibold text-sky-300 hover:bg-sky-500/25"
            >
              Mic
            </button>
            <button
              type="button"
              onClick={onRunVoice}
              disabled={voiceBusy}
              className="flex items-center gap-2 rounded-xl bg-emerald-500 px-5 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
            >
              <Mic className="h-4 w-4" />
              {voiceBusy ? "Calling..." : "Run Voice AI"}
            </button>
          </div>
          <div className="mt-3 max-h-40 space-y-2 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs">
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
          </div>
        </div>

        <div className="flex flex-col justify-between rounded-xl border border-slate-800 bg-slate-950/70 p-4">
          <div>
            <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-emerald-400">
              <TrendingDown className="h-4 w-4" /> Dynamic Pricing Time Simulator
            </div>
            <p className="text-xs text-slate-400">
              Fast-forward closing time to watch surplus prices decay toward the safety floor (
              <code className="text-slate-300">P_min</code>).
            </p>
          </div>
          <div className="mt-4">
            <div className="mb-1 flex justify-between text-xs text-slate-300">
              <span>Now</span>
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
      </div>
    </section>
  );
}
