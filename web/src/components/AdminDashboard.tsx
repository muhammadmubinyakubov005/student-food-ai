"use client";

import {
  Bike,
  CheckCircle2,
  ClipboardList,
  Leaf,
  PhoneCall,
  RotateCcw,
  Sparkles,
  Store,
  Wallet,
} from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";
import { AuditLogItem, DisputeCase, ImpactMetrics, VoiceLogItem } from "@/lib/types";

interface AdminDashboardProps {
  lang: Lang;
  impact: ImpactMetrics;
  disputes: DisputeCase[];
  voiceLogs: VoiceLogItem[];
  auditLogs: AuditLogItem[];
  resetBusy: boolean;
  onResolveDispute: (disputeId: string, decision: "dismiss" | "approve_appeal" | "uphold") => void;
  onResetDemo: () => void;
}

export function AdminDashboard({
  lang,
  impact,
  disputes,
  voiceLogs,
  auditLogs,
  resetBusy,
  onResolveDispute,
  onResetDemo,
}: AdminDashboardProps) {
  const t = I18N[lang];

  const kpis = [
    {
      label: t.adminKpis.meals,
      value: String(impact.totalMealsRescued),
      icon: CheckCircle2,
      color: "text-emerald-400",
    },
    {
      label: t.adminKpis.foodKg,
      value: `${impact.totalFoodKgRescued} kg`,
      icon: Leaf,
      color: "text-emerald-400",
    },
    {
      label: t.adminKpis.co2,
      value: `${impact.totalCo2KgPrevented} kg`,
      icon: Sparkles,
      color: "text-sky-400",
    },
    {
      label: t.adminKpis.studentSavings,
      value: `$${impact.totalStudentSavingsUsd.toFixed(2)}`,
      icon: Wallet,
      color: "text-amber-300",
    },
    {
      label: t.adminKpis.merchantRecovered,
      value: `$${impact.totalRestaurantRecoveredUsd.toFixed(2)}`,
      icon: Store,
      color: "text-emerald-300",
    },
    {
      label: t.adminKpis.courierIncome,
      value: `$${impact.totalCourierEarningsUsd.toFixed(2)}`,
      icon: Bike,
      color: "text-sky-300",
    },
  ];

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-end">
        <button
          type="button"
          disabled={resetBusy}
          onClick={onResetDemo}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3.5 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          <RotateCcw className="h-3.5 w-3.5" />
          {resetBusy ? t.adminResetting : t.adminResetDemo}
        </button>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {kpis.map((m) => (
          <div key={m.label} className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <m.icon className={`mb-2 h-5 w-5 ${m.color}`} />
            <div className="text-2xl font-bold text-white">{m.value}</div>
            <div className="text-xs text-slate-400">{m.label}</div>
          </div>
        ))}
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <h3 className="mb-3 text-base font-semibold text-white">{t.disputeQueueTitle}</h3>
        <div className="space-y-3">
          {disputes.map((d) => {
            const isResolved = d.status === "dismissed" || d.status === "upheld";
            return (
              <div
                key={d.id}
                className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-white">
                    {d.orderCode} · Target: {d.targetRole} · {d.category}
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-semibold ${
                      isResolved
                        ? "bg-emerald-500/20 text-emerald-300"
                        : d.collusionFlag
                        ? "bg-amber-500/20 text-amber-300"
                        : "bg-sky-500/20 text-sky-300"
                    }`}
                  >
                    {isResolved
                      ? `${t.resolvedPrefix} ${d.status.toUpperCase()}`
                      : d.collusionFlag
                      ? t.collusionBadge
                      : t.humanReviewBadge}
                  </span>
                </div>
                <p className="mt-1.5 text-slate-400">{d.description}</p>
                <div className="mt-2 flex flex-wrap gap-4 text-slate-300">
                  <span>
                    {t.crossBuyerFresh} <strong>{d.crossBuyerFreshYes}</strong>
                  </span>
                  <span>
                    {t.issueLabel} <strong>{d.crossBuyerFreshNo}</strong>
                  </span>
                  <span>
                    {t.appealLabel} <strong>{d.appealState}</strong>
                  </span>
                </div>
                {!isResolved && (
                  <div className="mt-3 flex flex-wrap gap-2 border-t border-slate-800 pt-3">
                    <button
                      type="button"
                      onClick={() => onResolveDispute(d.id, "dismiss")}
                      className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 font-semibold text-emerald-300 hover:bg-emerald-500/25"
                    >
                      {t.dismissCollusionBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => onResolveDispute(d.id, "approve_appeal")}
                      className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1 font-semibold text-sky-300 hover:bg-sky-500/25"
                    >
                      {t.approveAppealBtn}
                    </button>
                    <button
                      type="button"
                      onClick={() => onResolveDispute(d.id, "uphold")}
                      className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 font-semibold text-rose-300 hover:bg-rose-500/25"
                    >
                      {t.upholdStrikeBtn}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Live Voice AI Logs & Immutable Audit Ledger */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
          <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-white">
            <PhoneCall className="h-4 w-4 text-emerald-400" /> {t.voiceLogsTitle}
          </h3>
          {voiceLogs.length === 0 ? (
            <p className="text-xs text-slate-400">{t.noLogsYet}</p>
          ) : (
            <div className="max-h-72 space-y-2.5 overflow-y-auto pr-1 text-xs">
              {voiceLogs.map((log) => (
                <div
                  key={log.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-semibold text-emerald-300">
                      {log.role.toUpperCase()} · {log.direction}
                    </span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {new Date(log.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                    </span>
                  </div>
                  <div className="mt-1 font-medium text-white">{log.summary}</div>
                  <div className="text-[11px] text-slate-400">{log.callerLabel}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
          <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-white">
            <ClipboardList className="h-4 w-4 text-sky-400" /> {t.auditLogsTitle}
          </h3>
          {auditLogs.length === 0 ? (
            <p className="text-xs text-slate-400">{t.noLogsYet}</p>
          ) : (
            <div className="max-h-72 space-y-2 overflow-y-auto pr-1 text-xs">
              {auditLogs.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-xl border border-slate-800 bg-slate-950/70 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono font-semibold text-sky-300">{entry.action}</span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {new Date(entry.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                        hour12: false,
                      })}
                    </span>
                  </div>
                  <p className="mt-1 text-slate-300">{entry.detail}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}