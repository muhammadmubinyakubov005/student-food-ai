"use client";

import { useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  CreditCard,
  ShieldCheck,
  X,
} from "lucide-react";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { Lang } from "@/lib/i18n";
import type { PricedFoodBatch } from "./StudentMarketplace";

interface OrderCheckoutModalProps {
  open: boolean;
  batch: PricedFoodBatch | null;
  mode: "self_pickup" | "student_delivery";
  ownContainer: boolean;
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
  onClose: () => void;
  onConfirm: (payment: { paymentMethod: "card_p2p"; paymentRef?: string }) => void;
}

const PILOT_CARD_NUMBER = (process.env.NEXT_PUBLIC_PILOT_CARD_NUMBER ?? "").trim();
const PILOT_CARD_HOLDER = (process.env.NEXT_PUBLIC_PILOT_CARD_HOLDER ?? "").trim();

export function OrderCheckoutModal({
  open,
  batch,
  mode,
  ownContainer,
  lang,
  currency,
  uzsRate,
  onClose,
  onConfirm,
}: OrderCheckoutModalProps) {
  const [agreed, setAgreed] = useState(false);
  const [paymentRef, setPaymentRef] = useState("");
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) {
      setAgreed(false);
      setPaymentRef("");
      setCopied(false);
    }
  }, [open, batch?.id, mode]);

  if (!open || !batch) return null;

  const isUz = lang === "uz";
  const ecoBonus = mode === "self_pickup" && ownContainer;
  const subtotalUsd = batch.currentPrice;
  const ecoDiscountUsd = ecoBonus ? Math.round(subtotalUsd * 0.05 * 100) / 100 : 0;
  const deliveryFeeUsd = mode === "student_delivery" ? 0.45 : 0;
  const totalUsd = Math.round((subtotalUsd - ecoDiscountUsd + deliveryFeeUsd) * 100) / 100;

  const handleCopyCard = () => {
    if (!PILOT_CARD_NUMBER || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(PILOT_CARD_NUMBER.replace(/\s+/g, "")).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-3 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
    >
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-3xl border border-slate-700/80 bg-slate-900 p-5 text-slate-100 shadow-2xl sm:p-6">
        {/* Header */}
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h3 className="text-lg font-bold text-white">
              <span>{isUz ? "Buyurtmani tasdiqlash" : "Confirm Order"}</span>
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              <span>
                {isUz
                  ? "Oldindan onlayn to'lov va bekor qilish qoidasi bilan tanishing."
                  : "Review pre-payment and cancellation rules before confirming."}
              </span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isUz ? "Yopish" : "Close"}
            className="rounded-xl border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Order Summary */}
        <div className="mb-4 space-y-2 rounded-2xl border border-slate-800 bg-slate-950/70 p-4 text-xs">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-semibold text-white">{batch.title}</p>
              <p className="text-slate-400">
                <span>{batch.restaurantName}</span>
                <span> · </span>
                <span>
                  {mode === "student_delivery"
                    ? isUz
                      ? "Talaba kuryer"
                      : "Student Delivery"
                    : isUz
                    ? "O'zim olib ketaman"
                    : "Self-Pickup"}
                </span>
              </p>
            </div>
            <span className="rounded-lg bg-emerald-500/15 px-2 py-0.5 font-semibold text-emerald-400">
              -{batch.discountPercent}%
            </span>
          </div>

          <div className="space-y-1 border-t border-slate-800/80 pt-2 text-slate-300">
            <div className="flex justify-between">
              <span>{isUz ? "Taom narxi" : "Meal price"}</span>
              <span>{formatMoney(subtotalUsd, currency, uzsRate)}</span>
            </div>
            {ecoBonus && ecoDiscountUsd > 0 && (
              <div className="flex justify-between text-emerald-400">
                <span>{isUz ? "O'z idishim eco chegirma (-5%)" : "Own container bonus (-5%)"}</span>
                <span>-{formatMoney(ecoDiscountUsd, currency, uzsRate)}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span>{isUz ? "Yetkazib berish" : "Delivery fee"}</span>
              <span>
                {deliveryFeeUsd > 0
                  ? formatMoney(deliveryFeeUsd, currency, uzsRate)
                  : currency === "UZS"
                  ? "0 so'm"
                  : "$0.00"}
              </span>
            </div>
            <div className="flex justify-between border-t border-slate-800 pt-2 text-sm font-bold text-white">
              <span>{isUz ? "Jami to'lov" : "Total due"}</span>
              <span className="text-emerald-400">{formatMoney(totalUsd, currency, uzsRate)}</span>
            </div>
          </div>
        </div>

        {/* Strict Cancellation Warning Box */}
        <div className="mb-4 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-100">
          <div className="mb-1.5 flex items-center gap-2 font-bold text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {isUz
                ? "Diqqat! Buyurtmani bekor qilish (atmen) qoidasi"
                : "Important! Cancellation Policy"}
            </span>
          </div>
          <ul className="space-y-1.5 pl-4 text-[11px] leading-relaxed text-amber-100/90 list-disc">
            <li>
              <span>
                {isUz
                  ? "Buyurtma tasdiqlangach, uni faqat "
                  : "After confirming, you may cancel only within "}
              </span>
              <strong className="text-white">{isUz ? "3 daqiqa ichida" : "3 minutes"}</strong>
              <span>
                {isUz
                  ? " va kuryer taomni olib ketishidan oldin bekor qilish mumkin."
                  : " and strictly before pickup."}
              </span>
            </li>
            <li>
              <strong className="text-white">
                {isUz ? "3 daqiqa o'tgach" : "Once 3 minutes pass"}
              </strong>
              <span>
                {isUz
                  ? " yoki kuryer taomni olib ketgach, bekor qilish tugmasi avtomatik yopiladi — keyin atmen qilib bo'lmaydi."
                  : " or the meal is picked up, cancellation locks automatically and cannot be reopened."}
              </span>
            </li>
            <li>
              <span>
                {isUz
                  ? "Taom issiq va yangi saqlanishi uchun oshxona buyurtmangizni darhol tayyorlaydi."
                  : "Partner kitchens start preparing your meal immediately to keep it hot and fresh."}
              </span>
            </li>
          </ul>
          <div className="mt-2 flex items-center gap-1.5 rounded-xl bg-amber-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-amber-200">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            <span>
              {isUz
                ? "Bekor qilish oynasi: buyurtmadan so'ng 03:00"
                : "Cancellation window: 03:00 after ordering"}
            </span>
          </div>
        </div>

        {/* Online Pre-Payment Section */}
        <div className="mb-4 space-y-2.5 rounded-2xl border border-slate-800 bg-slate-950/70 p-4 text-xs">
          <div className="flex items-center gap-2 font-bold text-white">
            <CreditCard className="h-4 w-4 text-emerald-400" />
            <span>
              {isUz ? "Oldindan onlayn to'lov" : "Online Pre-Payment"}
            </span>
          </div>
          <p className="text-[11px] text-slate-400">
            <span>
              {isUz
                ? "Naqd to'lov mavjud emas — to'lov oldindan onlayn qilinadi."
                : "Cash is not accepted — orders are paid online in advance."}
            </span>
          </p>

          {/* Active Method: Pilot Card P2P */}
          <div className="rounded-xl border border-emerald-500/50 bg-emerald-500/10 p-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-semibold text-emerald-300">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {isUz
                    ? "Karta orqali oldindan to'lov (Uzcard / Humo)"
                    : "Card Pre-Payment (Uzcard / Humo)"}
                </span>
              </div>
              <span className="rounded-full bg-emerald-500 px-2 py-0.5 text-[10px] font-bold text-slate-950">
                {isUz ? "Faol" : "Active"}
              </span>
            </div>

            {PILOT_CARD_NUMBER ? (
              <div className="mt-2.5 rounded-xl border border-emerald-500/30 bg-slate-950/80 p-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="font-mono text-sm font-bold tracking-wider text-white">
                      {PILOT_CARD_NUMBER}
                    </div>
                    {PILOT_CARD_HOLDER && (
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        {PILOT_CARD_HOLDER}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyCard}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/30"
                  >
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copied ? (isUz ? "Nusxalandi" : "Copied") : isUz ? "Nusxalash" : "Copy"}</span>
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-2.5 rounded-xl border border-slate-700 bg-slate-950/80 p-2.5 text-[11px] leading-relaxed text-slate-300">
                <span>
                  {isUz
                    ? "Pilot karta raqami hali sozlanmagan — sinov rejimida to'lovni tasdiqlab davom etishingiz mumkin. Egasi karta raqamini ulashi bilan shu yerda chiqadi."
                    : "Pilot card number is not configured yet — you may confirm in pilot mode. Once the founder connects the card number, it will appear here."}
                </span>
              </div>
            )}

            <div className="mt-2.5">
              <label className="mb-1 block text-[11px] text-slate-300">
                <span>
                  {isUz
                    ? "O'tkazma izohi / chek raqami (ixtiyoriy)"
                    : "Transfer reference / note (optional)"}
                </span>
              </label>
              <input
                type="text"
                maxLength={64}
                value={paymentRef}
                onChange={(e) => setPaymentRef(e.target.value)}
                placeholder={isUz ? "Masalan: Humo chek #4821" : "e.g. Receipt #4821"}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Upcoming Gateways */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled
              className="flex cursor-not-allowed items-center justify-between rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2 text-[11px] text-slate-500"
            >
              <span className="font-semibold">Payme</span>
              <span className="rounded-md bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                {isUz ? "Tez kunda" : "Soon"}
              </span>
            </button>
            <button
              type="button"
              disabled
              className="flex cursor-not-allowed items-center justify-between rounded-xl border border-slate-800 bg-slate-900/70 px-3 py-2 text-[11px] text-slate-500"
            >
              <span className="font-semibold">Click</span>
              <span className="rounded-md bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                {isUz ? "Tez kunda" : "Soon"}
              </span>
            </button>
          </div>
        </div>

        {/* Consent Checkbox */}
        <label className="mb-4 flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs text-slate-200">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-500"
          />
          <span className="leading-relaxed">
            {isUz
              ? "Oldindan onlayn to'lov sharti va 3 daqiqadan keyin bekor qilib bo'lmasligi bilan tanishdim va roziman."
              : "I understand and agree to advance online payment and the 3-minute cancellation lock."}
          </span>
        </label>

        {/* Actions */}
        <div className="flex gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
          >
            <span>{isUz ? "Orqaga" : "Back"}</span>
          </button>
          <button
            type="button"
            disabled={!agreed}
            onClick={() =>
              onConfirm({
                paymentMethod: "card_p2p",
                paymentRef: paymentRef.trim() || undefined,
              })
            }
            className="flex-1 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <span>
              {isUz
                ? "To'lov qildim — Buyurtmani tasdiqlash"
                : "I Paid — Confirm Order"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
