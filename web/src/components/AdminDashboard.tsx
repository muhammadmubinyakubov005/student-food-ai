"use client";

import { useState } from "react";
import {
  AlertTriangle,
  Bike,
  CheckCircle2,
  ClipboardList,
  Clock,
  CreditCard,
  Download,
  Leaf,
  Loader2,
  PhoneCall,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Store,
  Wallet,
  XCircle,
} from "lucide-react";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { I18N, Lang } from "@/lib/i18n";
import {
  computeDeadlineRemaining,
  filterPendingVerificationOrders,
  isPayoutEligiblePaymentStatus,
} from "@/lib/manualPaymentFlow";
import { ImpactCharts } from "./ImpactCharts";
import {
  AuditLogItem,
  DisputeCase,
  ImpactMetrics,
  OrderItem,
  PaymentItem,
  Restaurant,
  StudentApplication,
  VoiceLogItem,
  WeeklyPayoutSummary,
} from "@/lib/types";

type AdminSection = "overview" | "approvals" | "payments" | "logs";

interface AdminDashboardProps {
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
  impact: ImpactMetrics;
  restaurants: Restaurant[];
  studentApplications: StudentApplication[];
  orders?: OrderItem[];
  payments: PaymentItem[];
  weeklyPayouts: WeeklyPayoutSummary | null;
  disputes: DisputeCase[];
  voiceLogs: VoiceLogItem[];
  auditLogs: AuditLogItem[];
  resetBusy: boolean;
  paymentActionBusy?: Record<string, "confirm" | "reject">;
  onConfirmManualPayment?: (orderId: string, note?: string) => Promise<void> | void;
  onRejectManualPayment?: (orderId: string, reason: string) => Promise<void> | void;
  onRefreshState?: () => void;
  onResolveDispute: (disputeId: string, decision: "dismiss" | "approve_appeal" | "uphold") => void;
  onUpdateRestaurantStatus: (
    restaurantId: string,
    status: "verified" | "pending" | "suspended"
  ) => void;
  onUpdateCommission: (restaurantId: string, rate: number) => void;
  onVerifyStudentApp: (studentId: string, status: "verified" | "rejected") => void;
  onRefundOrder: (orderId: string) => void;
  onRunSundayPayout: () => void;
  onTestPayme: (orderCode: string) => void;
  onTestClick: (orderCode: string) => void;
  onResetDemo: () => void;
}

export function AdminDashboard({
  lang,
  currency,
  uzsRate,
  impact,
  restaurants,
  studentApplications,
  orders = [],
  payments,
  weeklyPayouts,
  disputes,
  voiceLogs,
  auditLogs,
  resetBusy,
  paymentActionBusy = {},
  onConfirmManualPayment,
  onRejectManualPayment,
  onRefreshState,
  onResolveDispute,
  onUpdateRestaurantStatus,
  onUpdateCommission,
  onVerifyStudentApp,
  onRefundOrder,
  onRunSundayPayout,
  onTestPayme,
  onTestClick,
  onResetDemo,
}: AdminDashboardProps) {
  const t = I18N[lang];
  const [section, setSection] = useState<AdminSection>("overview");
  const [commDrafts, setCommDrafts] = useState<Record<string, number>>({});
  const [rejectReasons, setRejectReasons] = useState<Record<string, string>>({});
  const pendingVerifications = filterPendingVerificationOrders(orders, payments);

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
      value: formatMoney(impact.totalStudentSavingsUsd, currency, uzsRate),
      icon: Wallet,
      color: "text-amber-300",
    },
    {
      label: t.adminKpis.merchantRecovered,
      value: formatMoney(impact.totalRestaurantRecoveredUsd, currency, uzsRate),
      icon: Store,
      color: "text-emerald-300",
    },
    {
      label: t.adminKpis.courierIncome,
      value: formatMoney(impact.totalCourierEarningsUsd, currency, uzsRate),
      icon: Bike,
      color: "text-sky-300",
    },
  ];

  const handleExportCsv = () => {
    if (!weeklyPayouts) return;
    const header = "Restaurant,CommissionRate,Orders,GrossUSD,CommissionUSD,NetPayoutUSD\n";
    const body = weeklyPayouts.rows
      .map(
        (r) =>
          `"${r.restaurantName}",${Math.round(r.commissionRate * 100)}%,${r.ordersCount},${r.grossUsd.toFixed(2)},${r.commissionUsd.toFixed(2)},${r.netPayoutUsd.toFixed(2)}`
      )
      .join("\n");
    const blob = new Blob([header + body], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `student-food-ai-payouts-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const navItems: Array<{ id: AdminSection; label: string; badge?: number }> = [
    { id: "overview", label: t.adminTabs.overview },
    { id: "approvals", label: t.adminTabs.approvals },
    { id: "payments", label: t.adminTabs.payments, badge: pendingVerifications.length },
    { id: "logs", label: t.adminTabs.logs },
  ];

  const firstOrderCode = payments[0]?.orderCode ?? "SF-101";

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => setSection(item.id)}
              className={`rounded-xl px-3.5 py-2 text-xs font-semibold transition ${
                section === item.id
                  ? "bg-emerald-500 text-slate-950"
                  : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
              }`}
            >
              {item.label}
              {item.badge !== undefined && item.badge > 0 && (
                <span className="ml-1.5 inline-flex items-center justify-center rounded-full bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold text-slate-950">
                  {item.badge}
                </span>
              )}
            </button>
          ))}
        </div>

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

      {/* SECTION 1: Overview & Disputes */}
      {section === "overview" && (
        <div className="space-y-6">
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {kpis.map((m) => (
              <div
                key={m.label}
                className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5"
              >
                <m.icon className={`mb-2 h-5 w-5 ${m.color}`} />
                <div className="text-2xl font-bold text-white">{m.value}</div>
                <div className="text-xs text-slate-400">{m.label}</div>
              </div>
            ))}
          </div>

          <ImpactCharts
            impact={impact}
            restaurants={restaurants}
            lang={lang}
            currency={currency}
            uzsRate={uzsRate}
          />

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
        </div>
      )}

      {/* SECTION 2: Approvals & Commission */}
      {section === "approvals" && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-white">
              <Store className="h-4 w-4 text-emerald-400" /> {t.adminApprovals.restaurantsTitle}
            </h3>
            <div className="space-y-3 text-xs">
              {restaurants.map((rest) => {
                const status = rest.verificationStatus ?? "verified";
                const draftPct = commDrafts[rest.id] ?? Math.round(rest.commissionRate * 100);
                return (
                  <div
                    key={rest.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-white">{rest.name}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                            status === "verified"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : status === "pending"
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-rose-500/20 text-rose-300"
                          }`}
                        >
                          {status}
                        </span>
                      </div>
                      <p className="mt-0.5 text-slate-400">
                        {rest.category} · {rest.campusZone} · {rest.freshnessScore}% Fresh
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-slate-400">{t.adminApprovals.commissionLabel}:</span>
                      <input
                        type="number"
                        min={5}
                        max={25}
                        value={draftPct}
                        onChange={(e) =>
                          setCommDrafts((p) => ({
                            ...p,
                            [rest.id]: Math.max(5, Math.min(25, Number(e.target.value) || 10)),
                          }))
                        }
                        className="w-16 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-white"
                      />
                      <span className="text-slate-400">%</span>
                      <button
                        type="button"
                        onClick={() => onUpdateCommission(rest.id, draftPct / 100)}
                        className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 font-semibold text-sky-300 hover:bg-sky-500/25"
                      >
                        {t.adminApprovals.saveComm}
                      </button>

                      {status !== "verified" && (
                        <button
                          type="button"
                          onClick={() => onUpdateRestaurantStatus(rest.id, "verified")}
                          className="rounded-lg bg-emerald-500 px-2.5 py-1 font-semibold text-slate-950 hover:bg-emerald-400"
                        >
                          {t.adminApprovals.approve}
                        </button>
                      )}
                      {status !== "suspended" && (
                        <button
                          type="button"
                          onClick={() => onUpdateRestaurantStatus(rest.id, "suspended")}
                          className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 font-semibold text-rose-300 hover:bg-rose-500/25"
                        >
                          {t.adminApprovals.suspend}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-white">
              <ShieldCheck className="h-4 w-4 text-sky-400" /> {t.adminApprovals.studentsTitle}
            </h3>
            {studentApplications.length === 0 ? (
              <p className="text-xs text-slate-400">{t.adminApprovals.noPending}</p>
            ) : (
              <div className="space-y-3 text-xs">
                {studentApplications.map((stu) => (
                  <div
                    key={stu.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-white">{stu.fullName}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                            stu.status === "verified"
                              ? "bg-emerald-500/20 text-emerald-300"
                              : stu.status === "pending"
                              ? "bg-amber-500/20 text-amber-300"
                              : "bg-rose-500/20 text-rose-300"
                          }`}
                        >
                          {stu.status}
                        </span>
                      </div>
                      <p className="mt-0.5 text-slate-400">
                        {stu.university} · {stu.studentIdCode} · {stu.universityEmail} ·{" "}
                        {stu.dormRoom}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      {stu.status !== "verified" && (
                        <button
                          type="button"
                          onClick={() => onVerifyStudentApp(stu.id, "verified")}
                          className="rounded-lg bg-emerald-500 px-3 py-1 font-semibold text-slate-950 hover:bg-emerald-400"
                        >
                          {t.adminApprovals.approve}
                        </button>
                      )}
                      {stu.status !== "rejected" && (
                        <button
                          type="button"
                          onClick={() => onVerifyStudentApp(stu.id, "rejected")}
                          className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 font-semibold text-rose-300 hover:bg-rose-500/25"
                        >
                          {t.adminApprovals.reject}
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SECTION 3: Manual Card Verification Queue, Ledger & Sunday Payout */}
      {section === "payments" && (
        <div className="space-y-6">
          {/* Dedicated Pending Verification Queue (Manual Card P2P) */}
          <div className="rounded-2xl border border-amber-500/40 bg-slate-900/80 p-5">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                  <AlertTriangle className="h-4 w-4 text-amber-400" />
                  <span>
                    {lang === "uz"
                      ? `Kutilayotgan karta to'lovlari (${pendingVerifications.length})`
                      : `Pending Manual Card Verifications (${pendingVerifications.length})`}
                  </span>
                </h3>
                <p className="mt-0.5 text-xs text-amber-200/80">
                  {lang === "uz"
                    ? "Telegram xabari to'lov tasdig'i EMAS. Mablag' tushganini bank ilovasida tekshirib, faqat shu yerdan Confirm yoki Reject qiling."
                    : "Telegram alerts are NOT payment confirmations. Verify bank receipt first, then Confirm or Reject here."}
                </p>
              </div>
              {onRefreshState && (
                <button
                  type="button"
                  onClick={onRefreshState}
                  aria-label={lang === "uz" ? "Ro'yxatni yangilash" : "Refresh list"}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  <span>{lang === "uz" ? "Yangilash" : "Refresh"}</span>
                </button>
              )}
            </div>

            {pendingVerifications.length === 0 ? (
              <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4 text-xs text-slate-400">
                {lang === "uz"
                  ? "Hozircha tasdiq kutayotgan karta to'lovlari yo'q."
                  : "No pending manual card payments awaiting verification."}
              </div>
            ) : (
              <div className="space-y-3 text-xs">
                {pendingVerifications.map((item) => {
                  const busyAction = paymentActionBusy[item.orderId];
                  const isBusy = Boolean(busyAction);
                  const dl = computeDeadlineRemaining(item.paymentDeadlineAt);
                  const reasonVal = rejectReasons[item.orderId] ?? "";
                  return (
                    <div
                      key={item.orderId}
                      className="rounded-xl border border-amber-500/30 bg-slate-950/80 p-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono text-sm font-bold text-white">
                              {item.orderCode}
                            </span>
                            <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase text-amber-300">
                              {item.paymentStatus}
                            </span>
                            {dl.hasDeadline && (
                              <span className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-amber-200">
                                <Clock className="h-3 w-3" />
                                {dl.expired
                                  ? lang === "uz"
                                    ? "Muddat tugagan"
                                    : "Expired"
                                  : dl.formatted}
                              </span>
                            )}
                          </div>
                          <div className="text-slate-300">
                            <span>{item.studentName}</span> · <span>{item.restaurantName}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-[11px]">
                            <span className="text-slate-400">
                              {lang === "uz" ? "To'lov cheki (ref):" : "Payment ref:"}{" "}
                              <strong className="font-mono text-sky-300">{item.paymentRef}</strong>
                            </span>
                            <span className="text-slate-400">
                              {lang === "uz" ? "Summa:" : "Amount:"}{" "}
                              <strong className="text-emerald-400">
                                {formatMoney(item.amountUsd, currency, uzsRate)} ({item.amountUsd.toFixed(2)} {item.currency})
                              </strong>
                            </span>
                          </div>
                        </div>

                        <div className="flex w-full flex-col gap-2 sm:w-auto sm:items-end">
                          <input
                            type="text"
                            maxLength={240}
                            disabled={isBusy}
                            aria-label={
                              lang === "uz"
                                ? `${item.orderCode} uchun rad etish sababi`
                                : `Rejection reason for ${item.orderCode}`
                            }
                            value={reasonVal}
                            onChange={(e) =>
                              setRejectReasons((prev) => ({
                                ...prev,
                                [item.orderId]: e.target.value,
                              }))
                            }
                            placeholder={
                              lang === "uz"
                                ? "Rad etish sababi (ixtiyoriy)"
                                : "Rejection reason (optional)"
                            }
                            className="w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] text-white placeholder-slate-500 sm:w-56 disabled:opacity-50"
                          />
                          <div className="flex gap-2">
                            <button
                              type="button"
                              disabled={isBusy || !onConfirmManualPayment}
                              onClick={() => void onConfirmManualPayment?.(item.orderId)}
                              aria-label={
                                lang === "uz"
                                  ? `${item.orderCode} to'lovini tasdiqlash`
                                  : `Confirm payment for ${item.orderCode}`
                              }
                              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {busyAction === "confirm" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <CheckCircle2 className="h-3.5 w-3.5" />
                              )}
                              <span>
                                {busyAction === "confirm"
                                  ? lang === "uz"
                                    ? "Tasdiqlanmoqda..."
                                    : "Confirming..."
                                  : lang === "uz"
                                  ? "Tasdiqlash (Confirm)"
                                  : "Confirm"}
                              </span>
                            </button>
                            <button
                              type="button"
                              disabled={isBusy || !onRejectManualPayment}
                              onClick={() =>
                                void onRejectManualPayment?.(
                                  item.orderId,
                                  reasonVal.trim() || "Payment not received or invalid reference"
                                )
                              }
                              aria-label={
                                lang === "uz"
                                  ? `${item.orderCode} to'lovini rad etish`
                                  : `Reject payment for ${item.orderCode}`
                              }
                              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-bold text-rose-300 hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-50"
                            >
                              {busyAction === "reject" ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <XCircle className="h-3.5 w-3.5" />
                              )}
                              <span>
                                {busyAction === "reject"
                                  ? lang === "uz"
                                    ? "Rad etilmoqda..."
                                    : "Rejecting..."
                                  : lang === "uz"
                                  ? "Rad etish (Reject)"
                                  : "Reject"}
                              </span>
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="flex items-center gap-2 text-base font-semibold text-white">
                  <CreditCard className="h-4 w-4 text-emerald-400" /> {t.adminPayments.ledgerTitle}
                </h3>
                <p className="mt-0.5 text-xs text-slate-400">{t.adminPayments.ledgerSub}</p>
              </div>
              <div className="flex flex-wrap gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => onTestPayme(firstOrderCode)}
                  className="rounded-lg border border-cyan-500/40 bg-cyan-500/15 px-3 py-1.5 font-semibold text-cyan-300 hover:bg-cyan-500/25"
                >
                  {t.adminPayments.testPaymeBtn}
                </button>
                <button
                  type="button"
                  onClick={() => onTestClick(firstOrderCode)}
                  className="rounded-lg border border-sky-500/40 bg-sky-500/15 px-3 py-1.5 font-semibold text-sky-300 hover:bg-sky-500/25"
                >
                  {t.adminPayments.testClickBtn}
                </button>
              </div>
            </div>

            {payments.length === 0 ? (
              <p className="text-xs text-slate-400">{t.adminPayments.noPayments}</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-left text-xs">
                  <thead className="border-b border-slate-800 text-slate-400">
                    <tr>
                      <th className="py-2 pr-3">{t.adminPayments.orderCol}</th>
                      <th className="py-2 pr-3">{t.adminPayments.providerCol}</th>
                      <th className="py-2 pr-3">{t.adminPayments.grossCol}</th>
                      <th className="py-2 pr-3">{t.adminPayments.restNetCol}</th>
                      <th className="py-2 pr-3">{t.adminPayments.commCol}</th>
                      <th className="py-2 pr-3">{t.adminPayments.courierCol}</th>
                      <th className="py-2 pr-3">{t.adminPayments.statusCol}</th>
                      <th className="py-2 text-right">{t.adminPayments.actionCol}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 text-slate-200">
                    {payments.map((p) => (
                      <tr key={p.id}>
                        <td className="py-2.5 pr-3 font-mono font-semibold text-white">
                          {p.orderCode}
                        </td>
                        <td className="py-2.5 pr-3 uppercase text-sky-300">
                          {p.provider}
                          <div className="font-mono text-[10px] text-slate-500">
                            {p.providerTxId}
                          </div>
                        </td>
                        <td className="py-2.5 pr-3 font-semibold">
                          {formatMoney(p.grossAmountUsd, currency, uzsRate)}
                        </td>
                        <td className="py-2.5 pr-3 text-emerald-300">
                          {formatMoney(p.restaurantShareUsd, currency, uzsRate)}
                        </td>
                        <td className="py-2.5 pr-3 text-amber-300">
                          {formatMoney(p.platformCommissionUsd, currency, uzsRate)}
                        </td>
                        <td className="py-2.5 pr-3">
                          {formatMoney(p.courierShareUsd, currency, uzsRate)}
                        </td>
                        <td className="py-2.5 pr-3">
                          <span
                            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase ${
                              p.status === "released"
                                ? "bg-emerald-500/20 text-emerald-300"
                                : p.status === "refunded"
                                ? "bg-rose-500/20 text-rose-300"
                                : "bg-amber-500/20 text-amber-300"
                            }`}
                          >
                            {p.status}
                          </span>
                        </td>
                        <td className="py-2.5 text-right">
                          {p.status === "refunded" ? (
                            <span className="text-[11px] text-slate-500">
                              {t.adminPayments.refundedBadge}
                            </span>
                          ) : isPayoutEligiblePaymentStatus(p.status) ? (
                            <button
                              type="button"
                              onClick={() => onRefundOrder(p.orderId)}
                              className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25"
                            >
                              {t.adminPayments.refundBtn}
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-500">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {weeklyPayouts && (
            <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-white">
                    {t.adminPayments.payoutTitle}
                  </h3>
                  <p className="text-xs text-slate-400">
                    {t.adminPayments.nextSundayLabel}{" "}
                    <span className="font-mono text-emerald-300">
                      {weeklyPayouts.nextSundayIso.slice(0, 10)}
                    </span>{" "}
                    · {t.adminPayments.totalPendingLabel}{" "}
                    <strong className="text-emerald-400">
                      {formatMoney(weeklyPayouts.totalPendingNetUsd, currency, uzsRate)}
                    </strong>
                  </p>
                </div>
                <div className="flex flex-wrap gap-2 text-xs">
                  <button
                    type="button"
                    onClick={handleExportCsv}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 font-semibold text-slate-200 hover:bg-slate-700"
                  >
                    <Download className="h-3.5 w-3.5" /> {t.adminPayments.exportCsvBtn}
                  </button>
                  <button
                    type="button"
                    onClick={onRunSundayPayout}
                    className="rounded-lg bg-emerald-500 px-3.5 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400"
                  >
                    {t.adminPayments.runPayoutBtn}
                  </button>
                </div>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                {weeklyPayouts.rows.map((row) => (
                  <div
                    key={row.restaurantId}
                    className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs"
                  >
                    <div className="flex items-start justify-between">
                      <div>
                        <div className="text-sm font-semibold text-white">
                          {row.restaurantName}
                        </div>
                        <div className="text-slate-400">
                          {row.ordersCount} {t.adminPayments.ordersCountLabel} ·{" "}
                          {Math.round(row.commissionRate * 100)}% fee
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-sm font-bold text-emerald-400">
                          {formatMoney(row.netPayoutUsd, currency, uzsRate)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          {t.adminPayments.allTimeLabel}{" "}
                          {formatMoney(row.totalRecoveredAllTimeUsd, currency, uzsRate)}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {weeklyPayouts.history.length > 0 && (
                <div className="mt-4 border-t border-slate-800 pt-3">
                  <div className="mb-2 text-xs font-semibold text-slate-300">
                    {t.adminPayments.historyTitle}
                  </div>
                  <div className="flex flex-wrap gap-2 text-[11px]">
                    {weeklyPayouts.history.map((h) => (
                      <span
                        key={h.id}
                        className="rounded-lg border border-slate-800 bg-slate-950/70 px-2.5 py-1 text-slate-300"
                      >
                        {h.scheduledFor.slice(0, 10)} ·{" "}
                        <strong className="text-emerald-400">
                          {formatMoney(h.totalNetPayoutUsd, currency, uzsRate)}
                        </strong>{" "}
                        ({h.restaurantCount} rest.) · {h.status}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* SECTION 4: Voice & Audit Logs */}
      {section === "logs" && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <h3 className="mb-3 flex items-center gap-2 text-base font-semibold text-white">
              <PhoneCall className="h-4 w-4 text-emerald-400" /> {t.voiceLogsTitle}
            </h3>
            {voiceLogs.length === 0 ? (
              <p className="text-xs text-slate-400">{t.noLogsYet}</p>
            ) : (
              <div className="max-h-96 space-y-2.5 overflow-y-auto pr-1 text-xs">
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
              <div className="max-h-96 space-y-2 overflow-y-auto pr-1 text-xs">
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
      )}
    </section>
  );
}