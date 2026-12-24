"use client";

import { useState } from "react";
import { CheckCircle2, FileSignature, Lock, QrCode } from "lucide-react";
import { CourierProfile, OrderItem } from "@/lib/types";
import { isAccountUnlocked } from "@/lib/pricing";

interface CourierPortalProps {
  courier: CourierProfile;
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

export function CourierPortal({
  courier,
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
  const [pinInputs, setPinInputs] = useState<Record<string, string>>({});
  const unlocked = isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd);

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <div>
          <h2 className="text-xl font-bold text-white">{courier.name} · Campus Runner</h2>
          <p className="text-xs text-slate-400">
            {courier.studentIdCode} · Tier {courier.trustTier} (Max {courier.maxBatchSize} batch orders) · Earned ${courier.totalEarningsUsd.toFixed(2)}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
            {unlocked ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-emerald-400">
                <CheckCircle2 className="h-3.5 w-3.5" />{" "}
                {courier.agreementAccepted ? "Active & Agreement Signed" : "Agreement Pending"}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2.5 py-0.5 text-rose-300">
                <Lock className="h-3.5 w-3.5" /> LOCKED: until{" "}
                {courier.suspendedUntil ? courier.suspendedUntil.slice(0, 10) : "now"} AND Debt $
                {courier.unpaidDebtUsd.toFixed(2)}
              </span>
            )}
            <span className="text-slate-400">Rolling reserve: ${courier.rollingReserveUsd.toFixed(2)}</span>
          </div>
          <div className="mt-2 flex flex-wrap gap-2 text-xs">
            <button
              type="button"
              onClick={onOpenPledge}
              className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-emerald-300"
            >
              <FileSignature className="h-3.5 w-3.5" /> Digital Pledge
            </button>
            <button
              type="button"
              onClick={onSimulateBreach}
              className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-rose-300"
            >
              Test 6-mo + Debt Lock
            </button>
            <button
              type="button"
              onClick={onPayDebt}
              className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-amber-300"
            >
              Pay Debt
            </button>
            <button
              type="button"
              onClick={onResetLock}
              className="rounded-lg border border-slate-600 bg-slate-800 px-2.5 py-1 text-slate-300"
            >
              Reset
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={onToggleOnline}
          className={`rounded-xl px-5 py-2.5 text-sm font-semibold ${
            courier.isOnline
              ? "bg-emerald-500 text-slate-950"
              : "border border-slate-700 bg-slate-800 text-slate-300"
          }`}
        >
          {courier.isOnline ? "ONLINE (Accepting Batches)" : "OFFLINE"}
        </button>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {orders.map((order) => (
          <div key={order.id} className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <div className="flex items-start justify-between">
              <div>
                <div className="text-xs font-semibold text-sky-400">
                  {order.orderCode} · {order.status.toUpperCase()}
                </div>
                <h3 className="mt-1 text-base font-semibold text-white">{order.batchTitle}</h3>
                <p className="text-xs text-slate-400">
                  {order.restaurantName} → {order.studentDorm}
                </p>
              </div>
              <div className="text-right text-xs">
                <div className="font-bold text-white">${order.totalPaidUsd.toFixed(2)}</div>
                <div className="text-amber-300">Escrow: {order.escrowStatus}</div>
              </div>
            </div>

            <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/70 p-3 text-xs text-slate-300">
              <div>
                <QrCode className="mr-1 inline h-3.5 w-3.5 text-emerald-400" /> Pickup QR:{" "}
                <strong>{order.pickupQrCode}</strong>
              </div>
              <div className="mt-1">
                <Lock className="mr-1 inline h-3.5 w-3.5 text-sky-400" /> Secret Buyer Delivery PIN
                (demo view): <strong className="text-emerald-400">{order.deliveryPin}</strong>
              </div>
            </div>

            {order.status !== "delivered" && order.status !== "disputed" && (
              <div className="mt-4 space-y-2">
                <button
                  type="button"
                  onClick={() => onPickupQr(order.id)}
                  className="w-full rounded-xl border border-emerald-500/40 bg-emerald-500/15 py-2 text-xs font-semibold text-emerald-300"
                >
                  Handshake #1: Scan Pickup QR
                </button>
                <div className="flex gap-2">
                  <input
                    placeholder="Enter 4-digit PIN FIRST"
                    value={pinInputs[order.id] ?? ""}
                    onChange={(e) => setPinInputs((p) => ({ ...p, [order.id]: e.target.value }))}
                    className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={() => onVerifyPin(order, pinInputs[order.id] ?? "")}
                    className="rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950"
                  >
                    Handshake #2
                  </button>
                </div>
                <button
                  type="button"
                  onClick={() => onFlagPinIssue(order)}
                  className="w-full rounded-xl border border-rose-500/30 bg-rose-500/10 py-1.5 text-xs text-rose-300"
                >
                  Buyer Refused PIN → Trigger 30s AI Call
                </button>
              </div>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
