"use client";

import { useState } from "react";
import { CheckCircle2, FileSignature, Lock, MapPin, PackageCheck, QrCode } from "lucide-react";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { I18N, Lang } from "@/lib/i18n";
import { CourierProfile, OrderItem } from "@/lib/types";
import { isAccountUnlocked } from "@/lib/pricing";
import { CampusLiveMap } from "./CampusLiveMap";

interface CourierPortalProps {
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
  courier: CourierProfile;
  couriers: CourierProfile[];
  orders: OrderItem[];
  onToggleOnline: () => void;
  onOpenPledge: () => void;
  onSimulateBreach: () => void;
  onPayDebt: () => void;
  onResetLock: () => void;
  onPickupQr: (orderId: string) => void;
  onVerifyPin: (order: OrderItem, pin: string) => void;
  onFlagPinIssue: (order: OrderItem) => void;
}

type CourierView = "deliveries" | "map";

export function CourierPortal({
  lang,
  currency,
  uzsRate,
  courier,
  couriers,
  orders,
  onToggleOnline,
  onOpenPledge,
  onSimulateBreach,
  onPayDebt,
  onResetLock,
  onPickupQr,
  onVerifyPin,
  onFlagPinIssue,
}: CourierPortalProps) {
  const t = I18N[lang];
  const [view, setView] = useState<CourierView>("deliveries");
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const unlocked = isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd);

  const submitPin = (order: OrderItem) => {
    const val = (pinInputs[order.id] ?? "").trim();
    onVerifyPin(order, val);
    setPinInputs((p) => ({ ...p, [order.id]: "" }));
  };

  return (
    <section className="space-y-5">
      {/* Main Runner Status Bar */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-xl font-bold text-white">
              {courier.name} · {t.courierRunnerSuffix}
            </h2>
            <p className="text-xs text-slate-400">
              {courier.studentIdCode} · {t.tierLabel} {courier.trustTier} ({t.maxBatchLabel}{" "}
              {courier.maxBatchSize}) · {t.earnedLabel}{" "}
              {formatMoney(courier.totalEarningsUsd, currency, uzsRate)}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              {unlocked ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" />{" "}
                  {courier.agreementAccepted ? t.activeSigned : t.agreementPending}
                </span>
              ) : (
                <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-rose-300">
                  <Lock className="h-3.5 w-3.5" /> {t.lockedUntilPrefix}{" "}
                  {courier.suspendedUntil ? courier.suspendedUntil.slice(0, 10) : "now"} ·{" "}
                  {t.debtLabel} {formatMoney(courier.unpaidDebtUsd, currency, uzsRate)}
                </span>
              )}
              <span className="text-slate-400">
                {t.rollingReserveLabel} {formatMoney(courier.rollingReserveUsd, currency, uzsRate)}
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onOpenPledge}
              className="inline-flex items-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20"
            >
              <FileSignature className="h-4 w-4" /> {t.digitalPledgeBtn}
            </button>
            <button
              type="button"
              onClick={onToggleOnline}
              className={`rounded-xl px-5 py-2.5 text-xs font-semibold ${
                courier.isOnline
                  ? "bg-emerald-500 text-slate-950 hover:bg-emerald-400"
                  : "border border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700"
              }`}
            >
              {courier.isOnline ? t.onlineBtn : t.offlineBtn}
            </button>
          </div>
        </div>

        {/* Separated Demo Safety Controls Strip */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3 text-xs">
          <span className="text-slate-500">{t.courierTabs.demoToolsLabel}</span>
          <button
            type="button"
            onClick={onSimulateBreach}
            className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-rose-300 hover:bg-rose-500/20"
          >
            {t.testLockBtn}
          </button>
          <button
            type="button"
            onClick={onPayDebt}
            className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-300 hover:bg-amber-500/20"
          >
            {t.payDebtBtn}
          </button>
          <button
            type="button"
            onClick={onResetLock}
            className="rounded-lg border border-slate-600 bg-slate-800 px-2.5 py-1 text-slate-300 hover:bg-slate-700"
          >
            {t.resetBtn}
          </button>
        </div>
      </div>

      {/* Focused Courier Sub-Tabs */}
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setView("deliveries")}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
            view === "deliveries"
              ? "bg-emerald-500 text-slate-950"
              : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
          }`}
        >
          <PackageCheck className="h-3.5 w-3.5" />
          {t.courierTabs.deliveries} ({orders.length})
        </button>
        <button
          type="button"
          onClick={() => setView("map")}
          className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
            view === "map"
              ? "bg-emerald-500 text-slate-950"
              : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
          }`}
        >
          <MapPin className="h-3.5 w-3.5" />
          {t.courierTabs.routeMap}
        </button>
      </div>

      {view === "map" ? (
        <CampusLiveMap lang={lang} couriers={couriers} orders={orders} />
      ) : orders.length === 0 ? (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-6 text-center text-xs text-slate-400">
          {t.courierNoOrders}
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {orders.map((order) => {
            const pickedUp = order.status === "picked_up";
            const finished =
              order.status === "delivered" ||
              order.status === "disputed" ||
              order.status === "refunded";
            return (
              <div
                key={order.id}
                className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5"
              >
                <div className="flex items-start justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
                      <span className="text-sky-400">
                        {order.orderCode} · {order.status.toUpperCase()}
                      </span>
                      <span className="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] text-slate-300">
                        {order.fulfillmentMode === "student_delivery"
                          ? t.modeDelivery
                          : t.modePickup}
                      </span>
                    </div>
                    <h3 className="mt-1 text-base font-semibold text-white">
                      {order.batchTitle}
                    </h3>
                    <p className="text-xs text-slate-400">
                      {order.restaurantName} → {order.studentDorm}
                    </p>
                  </div>
                  <div className="text-right text-xs">
                    <div className="font-bold text-white">
                      {formatMoney(order.totalPaidUsd, currency, uzsRate)}
                    </div>
                    <div className="text-amber-300">
                      {t.escrowLabel}: {order.escrowStatus}
                    </div>
                  </div>
                </div>

                <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-300">
                  <div>
                    <QrCode className="mr-1 inline h-3.5 w-3.5 text-emerald-400" />{" "}
                    {t.pickupQrLabel}: <strong className="font-mono">{order.pickupQrCode}</strong>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <Lock className="mr-1 inline h-3.5 w-3.5 text-sky-400" /> {t.demoPinView}{" "}
                      <strong className="font-mono text-emerald-400">{order.deliveryPin}</strong>
                    </span>
                    {!finished && (
                      <button
                        type="button"
                        onClick={() =>
                          setPinInputs((p) => ({ ...p, [order.id]: order.deliveryPin }))
                        }
                        className="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[10px] font-medium text-sky-300 hover:bg-slate-700"
                      >
                        {t.fillDemoPin}
                      </button>
                    )}
                  </div>
                </div>

                {!finished && (
                  <div className="mt-4 space-y-2">
                    <button
                      type="button"
                      disabled={pickedUp}
                      onClick={() => onPickupQr(order.id)}
                      className={`w-full rounded-xl border py-2 text-xs font-semibold ${
                        pickedUp
                          ? "border-emerald-500/50 bg-emerald-500/20 text-emerald-300"
                          : "border-emerald-500/40 bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25"
                      }`}
                    >
                      {pickedUp ? `✓ ${t.handshake1Done}` : t.handshake1Btn}
                    </button>
                    <div className="flex gap-2">
                      <input
                        placeholder={t.pinPlaceholder}
                        value={pinInputs[order.id] ?? ""}
                        onChange={(e) =>
                          setPinInputs((p) => ({ ...p, [order.id]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            submitPin(order);
                          }
                        }}
                        className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                      />
                      <button
                        type="button"
                        onClick={() => submitPin(order)}
                        className="rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
                      >
                        {t.handshake2Btn}
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() => onFlagPinIssue(order)}
                      className="w-full rounded-xl border border-rose-500/30 bg-rose-500/10 py-1.5 text-xs text-rose-300 hover:bg-rose-500/20"
                    >
                      {t.flagPinBtn}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}