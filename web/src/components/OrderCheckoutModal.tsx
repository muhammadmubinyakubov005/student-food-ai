"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  CreditCard,
  Loader2,
  ShieldCheck,
  X,
} from "lucide-react";
import { fetchManualCardInfo } from "@/lib/api";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { Lang } from "@/lib/i18n";
import {
  createActionLockController,
  createCheckoutIdempotencyController,
  sanitizeUiApiError,
  validateManualPaymentRef,
} from "@/lib/manualPaymentFlow";
import { calculateOrderTotals } from "@/lib/pricing";
import type { ManualCardInfoResponse } from "@/lib/types";
import type { PricedFoodBatch } from "./StudentMarketplace";

export interface CheckoutSubmitPayload {
  paymentMethod: "card_p2p";
  paymentRef: string;
  idempotencyKey: string;
}

interface OrderCheckoutModalProps {
  open: boolean;
  batch: PricedFoodBatch | null;
  mode: "self_pickup" | "student_delivery";
  ownContainer: boolean;
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
  onClose: () => void;
  onConfirm: (payment: CheckoutSubmitPayload) => Promise<{ ok: boolean; error?: string }>;
}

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
  const [cardInfo, setCardInfo] = useState<ManualCardInfoResponse | null>(null);
  const [cardLoading, setCardLoading] = useState(false);
  const [cardError, setCardError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const lockRef = useRef(createActionLockController());
  const idemRef = useRef(createCheckoutIdempotencyController());

  useEffect(() => {
    if (!open) {
      setAgreed(false);
      setPaymentRef("");
      setCopied(false);
      setSubmitError(null);
      setSubmitting(false);
      idemRef.current.reset();
      return;
    }

    let active = true;
    setCardLoading(true);
    setCardError(null);
    void fetchManualCardInfo()
      .then((res) => {
        if (!active) return;
        if (res.ok && res.data) {
          setCardInfo(res.data);
        } else {
          setCardInfo(null);
          setCardError(sanitizeUiApiError(res.error, lang));
        }
      })
      .finally(() => {
        if (active) setCardLoading(false);
      });

    return () => {
      active = false;
    };
  }, [open, batch?.id, mode, lang]);

  if (!open || !batch) return null;

  const isUz = lang === "uz";
  const deadlineMinutes = cardInfo?.paymentDeadlineMinutes ?? 15;
  const { ecoBonus, subtotalUsd, ecoDiscountUsd, deliveryFeeUsd, totalUsd } = calculateOrderTotals(
    batch.currentPrice,
    1,
    mode,
    ownContainer
  );

  const refValidation = validateManualPaymentRef(paymentRef, lang);

  const handleCopyCard = () => {
    const rawCard = (cardInfo?.cardNumber ?? "").trim();
    if (!rawCard || typeof navigator === "undefined" || !navigator.clipboard) return;
    void navigator.clipboard.writeText(rawCard.replace(/\s+/g, "")).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  const handleSubmit = async () => {
    setSubmitError(null);
    const check = validateManualPaymentRef(paymentRef, lang);
    if (!check.valid) {
      setSubmitError(check.error ?? "Invalid payment reference");
      return;
    }

    const fingerprint = `${batch.id}:${mode}:${ownContainer ? "1" : "0"}:${check.cleaned.toLowerCase()}`;
    const idempotencyKey = idemRef.current.getKeyFor(fingerprint);

    const run = await lockRef.current.runExclusive("checkout_submit", async () => {
      setSubmitting(true);
      try {
        return await onConfirm({
          paymentMethod: "card_p2p",
          paymentRef: check.cleaned,
          idempotencyKey,
        });
      } finally {
        setSubmitting(false);
      }
    });

    if (!run.executed) return;
    if (run.value?.ok) {
      idemRef.current.reset();
      onClose();
    } else {
      setSubmitError(sanitizeUiApiError(run.value?.error, lang));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-3 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="checkout-modal-title"
    >
      <div className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-3xl border border-slate-700/80 bg-slate-900 p-5 text-slate-100 shadow-2xl sm:p-6">
        {/* Header */}
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h3 id="checkout-modal-title" className="text-lg font-bold text-white">
              {isUz ? "Karta orqali buyurtma berish" : "Manual Card Checkout"}
            </h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {isUz
                ? "Faqat karta orqali oldindan to'lov. Admin tasdig'idan so'ng QR va PIN ochiladi."
                : "Manual card transfer only. QR and Delivery PIN unlock after admin confirmation."}
            </p>
          </div>
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            aria-label={isUz ? "Yopish" : "Close"}
            className="rounded-xl border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700 disabled:opacity-40"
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
                {batch.restaurantName} ·{" "}
                {mode === "student_delivery"
                  ? isUz
                    ? "Talaba kuryer"
                    : "Student Delivery"
                  : isUz
                  ? "O'zim olib ketaman"
                  : "Self-Pickup"}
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

        {/* Manual Card P2P Section (ONLY card_p2p) */}
        <div className="mb-4 space-y-2.5 rounded-2xl border border-slate-800 bg-slate-950/70 p-4 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold text-white">
              <CreditCard className="h-4 w-4 text-emerald-400" />
              <span>{isUz ? "Karta orqali o'tkazma (card_p2p)" : "Manual Card Transfer (card_p2p)"}</span>
            </div>
            <span className="rounded-full bg-emerald-500 px-2 py-0.5 text-[10px] font-bold text-slate-950">
              {isUz ? "Faol" : "Active"}
            </span>
          </div>

          {cardLoading ? (
            <div className="flex items-center gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3 text-slate-300">
              <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
              <span>{isUz ? "Karta ma'lumotlari yuklanmoqda..." : "Loading card details..."}</span>
            </div>
          ) : cardError ? (
            <div className="rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-[11px] text-rose-200">
              {cardError}
            </div>
          ) : cardInfo?.configured && cardInfo.cardNumber ? (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-emerald-300">
                    {cardInfo.bankName}
                  </div>
                  <div className="mt-0.5 font-mono text-sm font-bold tracking-wider text-white">
                    {cardInfo.cardNumber}
                  </div>
                  {cardInfo.cardHolder && (
                    <div className="mt-0.5 text-[11px] text-slate-300">{cardInfo.cardHolder}</div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={handleCopyCard}
                  aria-label={isUz ? "Karta raqamini nusxalash" : "Copy card number"}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30"
                >
                  {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  <span>{copied ? (isUz ? "Nusxalandi" : "Copied") : isUz ? "Nusxalash" : "Copy"}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-[11px] leading-relaxed text-amber-100">
              {isUz
                ? "Karta raqami serverda hali sozlanmagan. To'lov rekvizitlari uchun administrator bilan bog'laning."
                : "Card details are not configured on the server yet."}
            </div>
          )}

          {/* Required Payment Reference Input */}
          <div>
            <label htmlFor="payment-ref-input" className="mb-1 block text-[11px] font-semibold text-slate-200">
              {isUz
                ? "O'tkazma cheki / tranzaksiya kodi (majburiy, 4–64 belgi)"
                : "Transfer receipt / payment reference (required, 4–64 chars)"}
            </label>
            <input
              id="payment-ref-input"
              type="text"
              required
              minLength={4}
              maxLength={64}
              disabled={submitting}
              value={paymentRef}
              onChange={(e) => {
                setPaymentRef(e.target.value);
                if (submitError) setSubmitError(null);
              }}
              placeholder={isUz ? "Masalan: HUMO-482199" : "e.g. HUMO-482199"}
              className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none disabled:opacity-50"
            />
            {paymentRef.length > 0 && !refValidation.valid && (
              <p className="mt-1 text-[11px] text-amber-300">{refValidation.error}</p>
            )}
          </div>
        </div>

        {/* Deadline & Verification Warning Box */}
        <div className="mb-4 rounded-2xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-100">
          <div className="mb-1.5 flex items-center gap-2 font-bold text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>
              {isUz ? "To'lov tekshiruvi va xavfsizlik qoidalari" : "Payment Verification & Rules"}
            </span>
          </div>
          <ul className="list-disc space-y-1.5 pl-4 text-[11px] leading-relaxed text-amber-100/90">
            <li>
              {isUz
                ? `Buyurtma 'pending_payment' holatida yaratiladi. To'lovni tekshirish muddati: ${deadlineMinutes} daqiqa.`
                : `Order is created in pending_payment status. Payment deadline: ${deadlineMinutes} minutes.`}
            </li>
            <li>
              <strong className="text-white">
                {isUz
                  ? "Telegram xabari to'lov tasdig'i hisoblanmaydi."
                  : "Telegram notifications are NOT payment confirmation."}
              </strong>{" "}
              {isUz
                ? "Admin pul tushganini bank ilovasida tekshirib tasdiqlamaguncha QR kod va Delivery PIN yashirin qoladi."
                : "QR code and Delivery PIN stay hidden until an admin confirms receipt in the bank app."}
            </li>
            <li>
              {isUz
                ? "Admin tasdiqlagandan keyin 3 daqiqa ichida (olib ketishdan oldin) bekor qilish mumkin."
                : "After admin confirmation, cancellation is allowed for 3 minutes before pickup."}
            </li>
          </ul>
          <div className="mt-2 flex items-center gap-1.5 rounded-xl bg-amber-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-amber-200">
            <Clock className="h-3.5 w-3.5 shrink-0" />
            <span>
              {isUz
                ? `To'lov muddati: ${deadlineMinutes}:00 · Holat: pending_payment`
                : `Payment deadline: ${deadlineMinutes}:00 · Status: pending_payment`}
            </span>
          </div>
        </div>

        {/* Consent Checkbox */}
        <label className="mb-4 flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-xs text-slate-200">
          <input
            type="checkbox"
            disabled={submitting}
            checked={agreed}
            onChange={(e) => setAgreed(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-500"
          />
          <span className="leading-relaxed">
            {isUz
              ? "To'lov admin bank tekshiruvidan so'ng tasdiqlanishini, QR/PIN tasdiqdan keyin ochilishini va 3 daqiqalik bekor qilish qoidasini tushundim."
              : "I understand payment requires admin bank verification before QR/PIN unlock and the 3-minute cancel rule."}
          </span>
        </label>

        {submitError && (
          <div
            role="alert"
            className="mb-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            {submitError}
          </div>
        )}

        {/* Actions */}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={submitting}
            onClick={onClose}
            className="rounded-xl border border-slate-700 bg-slate-800 px-4 py-2.5 text-xs font-semibold text-slate-200 hover:bg-slate-700 disabled:opacity-40"
          >
            {isUz ? "Orqaga" : "Back"}
          </button>
          <button
            type="button"
            disabled={!agreed || !refValidation.valid || submitting}
            onClick={() => void handleSubmit()}
            className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2.5 text-xs font-bold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {submitting ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>{isUz ? "Yuborilmoqda..." : "Submitting..."}</span>
              </>
            ) : (
              <>
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>
                  {isUz ? "To'lov chekini yuborish" : "Submit Payment Reference"}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
