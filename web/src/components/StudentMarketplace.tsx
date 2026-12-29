"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Ban,
  Clock,
  CreditCard,
  Leaf,
  Lock,
  MapPin,
  MessageSquare,
  QrCode,
  RefreshCw,
  Search,
  ShoppingBag,
  UtensilsCrossed,
} from "lucide-react";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { I18N, Lang } from "@/lib/i18n";
import {
  canRevealOrderSecrets,
  computeDeadlineRemaining,
  maskPaymentRefUi,
  normalizeOrderStatus,
} from "@/lib/manualPaymentFlow";
import { STUDENT_DELIVERY_FEE_USD } from "@/lib/pricing";
import { CourierProfile, FoodBatch, OrderItem } from "@/lib/types";
import { CampusLiveMap } from "./CampusLiveMap";
import { CheckoutSubmitPayload, OrderCheckoutModal } from "./OrderCheckoutModal";
import { PriceDecaySparkline } from "./PriceDecaySparkline";

export interface PricedFoodBatch extends FoodBatch {
  effectiveMinLeft: number;
  currentPrice: number;
  discountPercent: number;
  tierLabel: "Early Rescue" | "Evening Drop" | "Flash Clearance";
}

type FilterKey = "all" | "hot" | "bakery" | "halal" | "under2";
type SortKey = "price" | "time" | "distance";
type StudentView = "meals" | "orders" | "map";

interface StudentMarketplaceProps {
  batches: PricedFoodBatch[];
  couriers: CourierProfile[];
  orders: OrderItem[];
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
  ownContainer: boolean;
  courierOnline: boolean;
  smsBusyOrderId: string | null;
  cancelBusyOrderId: string | null;
  onToggleContainer: (checked: boolean) => void;
  onReserve: (
    batchId: string,
    mode: "self_pickup" | "student_delivery",
    payment: CheckoutSubmitPayload
  ) => Promise<{ ok: boolean; error?: string }>;
  onCancelOrder: (orderId: string) => void;
  onSendOrderPinSms: (order: OrderItem) => void;
  onRefreshState?: () => void;
}

export function StudentMarketplace({
  batches,
  couriers,
  orders,
  lang,
  currency,
  uzsRate,
  ownContainer,
  courierOnline,
  smsBusyOrderId,
  cancelBusyOrderId,
  onToggleContainer,
  onReserve,
  onCancelOrder,
  onSendOrderPinSms,
  onRefreshState,
}: StudentMarketplaceProps) {
  const t = I18N[lang];
  const [view, setView] = useState<StudentView>("meals");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState<FilterKey>("all");
  const [sortBy, setSortBy] = useState<SortKey>("price");
  const [checkoutTarget, setCheckoutTarget] = useState<{
    batch: PricedFoodBatch;
    mode: "self_pickup" | "student_delivery";
  } | null>(null);
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const expiredRefreshedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (view !== "orders") return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [view]);

  // Automatically re-check backend status once when a pending_payment deadline expires
  useEffect(() => {
    if (!onRefreshState) return;
    let shouldRefresh = false;
    for (const ord of orders) {
      if (ord.status !== "pending_payment" || !ord.paymentDeadlineAt) continue;
      const dl = computeDeadlineRemaining(ord.paymentDeadlineAt, nowMs);
      if (dl.hasDeadline && dl.expired && !expiredRefreshedRef.current.has(ord.id)) {
        expiredRefreshedRef.current.add(ord.id);
        shouldRefresh = true;
      }
    }
    if (shouldRefresh) {
      onRefreshState();
    }
  }, [orders, nowMs, onRefreshState]);

  const onlineCouriersCount = couriers.filter((c) => c.isOnline).length;

  const filteredBatches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return batches
      .filter((b) => {
        if (q) {
          const hay = `${b.title} ${b.restaurantName} ${b.storageType} ${b.allergens.join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        if (activeFilter === "hot") return b.storageType === "hot";
        if (activeFilter === "bakery") return b.storageType === "bakery";
        if (activeFilter === "halal") {
          return (b.dietaryTags ?? []).some((d) => d.toLowerCase() === "halal");
        }
        if (activeFilter === "under2") return b.currentPrice <= 2;
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "time") return a.effectiveMinLeft - b.effectiveMinLeft;
        if (sortBy === "distance") return a.walkMinutes - b.walkMinutes;
        return a.currentPrice - b.currentPrice;
      });
  }, [batches, searchQuery, activeFilter, sortBy]);

  const filterKeys: FilterKey[] = ["all", "hot", "bakery", "halal", "under2"];

  return (
    <section className="space-y-4">
      <OrderCheckoutModal
        open={Boolean(checkoutTarget)}
        batch={checkoutTarget?.batch ?? null}
        mode={checkoutTarget?.mode ?? "self_pickup"}
        ownContainer={ownContainer}
        lang={lang}
        currency={currency}
        uzsRate={uzsRate}
        onClose={() => setCheckoutTarget(null)}
        onConfirm={async (payment) => {
          if (!checkoutTarget) return { ok: false, error: "No batch selected" };
          const { batch, mode } = checkoutTarget;
          const res = await onReserve(batch.id, mode, payment);
          if (res.ok) {
            setCheckoutTarget(null);
            setView("orders");
          }
          return res;
        }}
      />

      {/* Clean Single-Row 3-Tab Navigation */}
      <div className="grid grid-cols-3 gap-1.5 rounded-2xl border border-slate-800 bg-slate-900/75 p-1.5">
        <button
          type="button"
          onClick={() => setView("meals")}
          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 text-[11px] font-bold transition sm:text-xs ${
            view === "meals"
              ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
              : "text-slate-300 hover:bg-slate-800"
          }`}
        >
          <UtensilsCrossed className="h-3.5 w-3.5 shrink-0" />
          <span>
            {lang === "uz" ? "Taomlar" : "Meals"} ({batches.length})
          </span>
        </button>
        <button
          type="button"
          onClick={() => setView("orders")}
          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 text-[11px] font-bold transition sm:text-xs ${
            view === "orders"
              ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
              : "text-slate-300 hover:bg-slate-800"
          }`}
        >
          <ShoppingBag className="h-3.5 w-3.5 shrink-0" />
          <span>
            {lang === "uz" ? "Buyurtmalar" : "Orders"} ({orders.length})
          </span>
        </button>
        <button
          type="button"
          onClick={() => setView("map")}
          className={`flex items-center justify-center gap-1.5 rounded-xl py-2.5 text-[11px] font-bold transition sm:text-xs ${
            view === "map"
              ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
              : "text-slate-300 hover:bg-slate-800"
          }`}
        >
          <MapPin className="h-3.5 w-3.5 shrink-0" />
          <span>
            {lang === "uz" ? "Xarita" : "Map"} ({onlineCouriersCount})
          </span>
        </button>
      </div>

      {/* VIEW 1: Surplus Meals Catalog */}
      {view === "meals" && (
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="relative min-w-[200px] flex-1">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-slate-400" />
              <input
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t.searchPlaceholder}
                className="w-full rounded-xl border border-slate-700 bg-slate-950 py-2 pl-9 pr-3 text-xs text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {filterKeys.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setActiveFilter(key)}
                  className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                    activeFilter === key
                      ? "bg-emerald-500 text-slate-950"
                      : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                  }`}
                >
                  {key === "under2" && currency === "UZS"
                    ? lang === "uz"
                      ? "26 000 so'mgacha"
                      : "Under 26 000 so'm"
                    : t.filters[key]}
                </button>
              ))}
            </div>

            <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-slate-800/80 pt-2 text-xs sm:w-auto sm:border-t-0 sm:pt-0">
              <label className="flex cursor-pointer items-center gap-1.5 text-emerald-300">
                <input
                  type="checkbox"
                  checked={ownContainer}
                  onChange={(e) => onToggleContainer(e.target.checked)}
                  className="accent-emerald-500"
                />
                <Leaf className="h-3.5 w-3.5" />
                <span>{lang === "uz" ? "O'z idishim (-5%)" : "Own box (-5%)"}</span>
              </label>

              <div className="flex items-center gap-1.5 text-slate-400">
                <span>{t.sortLabel}</span>
                <select
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as SortKey)}
                  className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-white"
                >
                  <option value="price">{t.sortOptions.price}</option>
                  <option value="time">{t.sortOptions.time}</option>
                  <option value="distance">{t.sortOptions.distance}</option>
                </select>
              </div>
            </div>
          </div>

          {filteredBatches.length === 0 ? (
            <div className="rounded-2xl border border-slate-800 bg-slate-900/60 p-8 text-center">
              <p className="text-sm font-semibold text-white">{t.emptyMealsTitle}</p>
              <p className="mt-1 text-xs text-slate-400">{t.emptyMealsSub}</p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setActiveFilter("all");
                }}
                className="mt-3 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
              >
                {t.clearFilters}
              </button>
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {filteredBatches.map((batch) => (
                <div
                  key={batch.id}
                  className="flex flex-col justify-between rounded-2xl border border-slate-800 bg-slate-900/70 p-5"
                >
                  <div>
                    <div className="mb-2 flex items-start justify-between gap-2">
                      <div>
                        <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-semibold text-emerald-400">
                          {batch.discountPercent}% OFF · {batch.tierLabel}
                        </span>
                        <h3 className="mt-2 text-lg font-semibold text-white">{batch.title}</h3>
                        <p className="text-xs text-slate-400">
                          {batch.restaurantName} · {batch.walkMinutes} {t.walkLabel} ·{" "}
                          {t.freshnessLabel} {batch.freshnessScore}%
                        </p>
                      </div>
                      <div className="text-right">
                        <div className="text-2xl font-bold text-emerald-400">
                          {formatMoney(batch.currentPrice, currency, uzsRate)}
                        </div>
                        <div className="text-xs text-slate-500 line-through">
                          {formatMoney(batch.originalPrice, currency, uzsRate)}
                        </div>
                      </div>
                    </div>

                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-1.5 text-xs">
                        <span className="rounded-lg bg-slate-800 px-2 py-1 text-slate-300">
                          <Clock className="mr-1 inline h-3 w-3 text-amber-400" />{" "}
                          {batch.effectiveMinLeft}
                          {t.leftMinLabel}
                        </span>
                        <span className="rounded-lg bg-slate-800 px-2 py-1 text-slate-300">
                          {t.cookedLabel} {batch.cookedAt} · {t.expLabel} {batch.expiresAt}
                        </span>
                        <span className="rounded-lg bg-slate-800 px-2 py-1 capitalize text-slate-300">
                          {t.storageLabel}: {batch.storageType}
                        </span>
                        {(batch.dietaryTags ?? []).length > 0 && (
                          <span className="rounded-lg bg-emerald-500/15 px-2 py-1 text-emerald-300">
                            {(batch.dietaryTags ?? []).join(", ")}
                          </span>
                        )}
                        {batch.allergens.filter((a) => a.toLowerCase() !== "halal").length > 0 && (
                          <span className="rounded-lg bg-amber-500/15 px-2 py-1 text-amber-200">
                            <span>{lang === "uz" ? "Allergen: " : "Allergens: "}</span>
                            <span>
                              {batch.allergens
                                .filter((a) => a.toLowerCase() !== "halal")
                                .join(", ")}
                            </span>
                          </span>
                        )}
                      </div>
                      <PriceDecaySparkline
                        originalPrice={batch.originalPrice}
                        minPrice={batch.minPrice}
                        totalWindowMinutes={batch.totalWindowMinutes}
                        currentMinutesLeft={batch.effectiveMinLeft}
                        initialQty={batch.initialQty}
                        remainingQty={batch.remainingQty}
                      />
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-4">
                    <span className="text-xs font-medium text-slate-300">
                      {batch.remainingQty} / {batch.initialQty} {t.leftPortionsLabel} ·{" "}
                      {t.floorLabel} {formatMoney(batch.minPrice, currency, uzsRate)}
                    </span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={batch.remainingQty <= 0}
                        onClick={() => setCheckoutTarget({ batch, mode: "self_pickup" })}
                        className="rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                      >
                        {t.selfPickup}{" "}
                        {ownContainer
                          ? "(-5%)"
                          : currency === "UZS"
                          ? "(0 so'm)"
                          : "($0 fee)"}
                      </button>
                      <button
                        type="button"
                        disabled={batch.remainingQty <= 0 || !courierOnline}
                        onClick={() => setCheckoutTarget({ batch, mode: "student_delivery" })}
                        className="rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
                      >
                        {t.studentDelivery} (+{formatMoney(STUDENT_DELIVERY_FEE_USD, currency, uzsRate)})
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 2: Active Orders (QR & Secret PIN) */}
      {view === "orders" && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
          <div className="mb-3">
            <h3 className="text-base font-semibold text-white">{t.myOrdersTitle}</h3>
            <p className="text-xs text-slate-400">{t.myOrdersSub}</p>
          </div>
          {orders.length === 0 ? (
            <p className="text-xs text-slate-400">{t.noOrdersYet}</p>
          ) : (
            <div className="grid gap-3 md:grid-cols-2">
              {orders.map((order) => {
                const safeStatus = normalizeOrderStatus(order.status);
                const isPendingPayment = safeStatus === "pending_payment";
                const isCancelled = safeStatus === "cancelled";
                const isExpired = safeStatus === "expired";
                const isRefunded = safeStatus === "refunded";
                const isTerminalClosed = isCancelled || isExpired || isRefunded || safeStatus === "unknown";
                const showSecrets = canRevealOrderSecrets(order);
                const payDeadline = computeDeadlineRemaining(order.paymentDeadlineAt, nowMs);

                const deadlineMs = order.cancelDeadlineAt
                  ? new Date(order.cancelDeadlineAt).getTime()
                  : 0;
                const secondsLeft =
                  deadlineMs > 0 ? Math.max(0, Math.ceil((deadlineMs - nowMs) / 1000)) : 0;
                const statusAllowsCancel =
                  safeStatus === "pending_payment" ||
                  safeStatus === "confirmed" ||
                  safeStatus === "reserved" ||
                  safeStatus === "batched_for_courier" ||
                  safeStatus === "courier_assigned";
                const canCancel =
                  safeStatus === "pending_payment"
                    ? true
                    : statusAllowsCancel && secondsLeft > 0;
                const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
                const ss = String(secondsLeft % 60).padStart(2, "0");
                const lockReason = !statusAllowsCancel
                  ? lang === "uz"
                    ? "Olib ketilgan"
                    : "Picked up"
                  : lang === "uz"
                  ? "3 daqiqa o'tdi"
                  : "3 min passed";
                const payLabel =
                  order.paymentMethod === "card_p2p"
                    ? lang === "uz"
                      ? "Karta orqali"
                      : "Card P2P"
                    : order.paymentMethod === "payme"
                    ? "Payme"
                    : order.paymentMethod === "click"
                    ? "Click"
                    : lang === "uz"
                    ? "Onlayn to'lov"
                    : "Online";
                const statusBadgeLabel = isPendingPayment
                  ? lang === "uz"
                    ? "TO'LOV TEKSHIRUVDA"
                    : "PENDING VERIFICATION"
                  : isCancelled
                  ? lang === "uz"
                    ? "BEKOR QILINGAN"
                    : "CANCELLED"
                  : isExpired
                  ? lang === "uz"
                    ? "MUDDATI TUGAGAN"
                    : "EXPIRED"
                  : isRefunded
                  ? lang === "uz"
                    ? "QAYTARILGAN"
                    : "REFUNDED"
                  : safeStatus === "unknown"
                  ? lang === "uz"
                    ? "HOLAT TEKSHIRILMOQDA"
                    : "CHECKING STATUS"
                  : safeStatus.toUpperCase();

                return (
                  <div
                    key={order.id}
                    className={`flex flex-col justify-between gap-3 rounded-xl border p-4 text-xs ${
                      isTerminalClosed
                        ? "border-rose-500/30 bg-rose-950/15 opacity-85"
                        : isPendingPayment
                        ? "border-amber-500/40 bg-amber-950/15"
                        : "border-slate-800 bg-slate-950/70"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5 font-semibold">
                          <span
                            className={
                              isTerminalClosed
                                ? "text-rose-400"
                                : isPendingPayment
                                ? "text-amber-300"
                                : "text-sky-400"
                            }
                          >
                            {order.orderCode} · {statusBadgeLabel}
                          </span>
                        </div>
                        <div className="mt-0.5 text-sm font-semibold text-white">
                          {order.batchTitle}
                        </div>
                        <div className="text-slate-400">
                          {order.restaurantName} ·{" "}
                          {order.fulfillmentMode === "student_delivery"
                            ? t.modeDelivery
                            : t.modePickup}
                        </div>
                        <div className="mt-1 inline-flex items-center gap-1 rounded-md bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300">
                          <CreditCard className="h-3 w-3 text-emerald-400" />
                          <span>{payLabel}</span>
                          {order.paymentRef && (
                            <span className="font-mono text-slate-400">
                              · {maskPaymentRefUi(order.paymentRef)}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-sm font-bold text-white">
                          {formatMoney(order.totalPaidUsd, currency, uzsRate)}
                        </div>
                        <div
                          className={`text-[11px] ${
                            isTerminalClosed
                              ? "text-rose-300"
                              : isPendingPayment
                              ? "text-amber-300"
                              : "text-emerald-300"
                          }`}
                        >
                          {isPendingPayment
                            ? lang === "uz"
                              ? "To'lov: kutilmoqda"
                              : "Payment: pending"
                            : `${t.escrowLabel}: ${order.escrowStatus}`}
                        </div>
                      </div>
                    </div>

                    {isPendingPayment ? (
                      <div className="space-y-2.5 border-t border-amber-500/25 pt-2.5">
                        <div className="rounded-lg border border-amber-500/35 bg-amber-500/10 p-3 text-[11px] text-amber-100">
                          <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-amber-300">
                            <span className="inline-flex items-center gap-1.5">
                              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                              {lang === "uz"
                                ? "To'lov admin tekshiruvini kutmoqda"
                                : "Awaiting admin payment verification"}
                            </span>
                            {payDeadline.hasDeadline && (
                              <span className="inline-flex items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 font-mono text-amber-200">
                                <Clock className="h-3 w-3" />
                                {payDeadline.expired
                                  ? lang === "uz"
                                    ? "Muddat tugadi"
                                    : "Expired"
                                  : payDeadline.formatted}
                              </span>
                            )}
                          </div>
                          <p className="mt-1.5 leading-relaxed text-amber-100/90">
                            {lang === "uz"
                              ? "Admin mablag' tushganini bank ilovasida tasdiqlamaguncha QR kod va Delivery PIN yashirin qoladi. Telegram xabari to'lov tasdig'i emas."
                              : "QR code and Delivery PIN stay hidden until admin confirms payment in the bank app."}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          {onRefreshState && (
                            <button
                              type="button"
                              onClick={onRefreshState}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-semibold text-slate-200 hover:bg-slate-700"
                            >
                              <RefreshCw className="h-3 w-3" />
                              <span>{lang === "uz" ? "Holatni yangilash" : "Refresh status"}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={cancelBusyOrderId === order.id}
                            onClick={() => onCancelOrder(order.id)}
                            className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
                          >
                            {cancelBusyOrderId === order.id
                              ? lang === "uz"
                                ? "Bekor qilinmoqda..."
                                : "Cancelling..."
                              : lang === "uz"
                              ? "Buyurtmani bekor qilish"
                              : "Cancel order"}
                          </button>
                        </div>
                      </div>
                    ) : isTerminalClosed ? (
                      <div className="flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] font-semibold text-rose-300">
                        <Ban className="h-3.5 w-3.5 shrink-0" />
                        <span>
                          {isExpired
                            ? lang === "uz"
                              ? "To'lov muddati (15 daqiqa) tugadi — buyurtma yopildi va porsiya qaytarildi."
                              : "Payment deadline expired — order closed and stock restored."
                            : isRefunded
                            ? lang === "uz"
                              ? "To'lov qaytarilgan (refunded)."
                              : "Order refunded."
                            : lang === "uz"
                            ? "Buyurtma bekor qilindi va porsiya qaytarildi."
                            : "Order cancelled and portion restored."}
                        </span>
                      </div>
                    ) : (
                      <div className="space-y-2.5 border-t border-slate-800 pt-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-3">
                            {showSecrets ? (
                              <>
                                <span className="inline-flex items-center gap-1 text-slate-300">
                                  <QrCode className="h-3.5 w-3.5 text-emerald-400" />
                                  <span>{t.pickupQrLabel}:</span>
                                  <strong className="font-mono">{order.pickupQrCode}</strong>
                                </span>
                                <span className="inline-flex items-center gap-1 text-slate-300">
                                  <Lock className="h-3.5 w-3.5 text-sky-400" />
                                  <span>{t.secretPinLabel}:</span>
                                  <strong className="font-mono text-emerald-400">
                                    {order.deliveryPin}
                                  </strong>
                                </span>
                              </>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-slate-400">
                                <Lock className="h-3.5 w-3.5 text-slate-500" />
                                <span>
                                  {lang === "uz"
                                    ? "QR va PIN tasdiqlangach ko'rsatiladi"
                                    : "QR & PIN hidden until verified"}
                                </span>
                              </span>
                            )}
                          </div>
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => setView("map")}
                              className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/25"
                            >
                              <MapPin className="h-3 w-3" />
                              <span>{t.studentTabs.trackOnMap}</span>
                            </button>
                            {showSecrets && (
                              <button
                                type="button"
                                disabled={smsBusyOrderId === order.id}
                                onClick={() => onSendOrderPinSms(order)}
                                className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                              >
                                <MessageSquare className="h-3 w-3" />
                                <span>
                                  {smsBusyOrderId === order.id ? t.sendingSms : t.sendPinSms}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Strict 3-Minute Cancellation Control / Hard Lock */}
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-900/90 px-2.5 py-2">
                          {canCancel ? (
                            confirmCancelId === order.id ? (
                              <div className="flex w-full flex-wrap items-center justify-between gap-2">
                                <span className="text-[11px] font-semibold text-amber-300">
                                  {lang === "uz"
                                    ? `Rostdan bekor qilasizmi? (${mm}:${ss})`
                                    : `Confirm cancel? (${mm}:${ss})`}
                                </span>
                                <div className="flex gap-1.5">
                                  <button
                                    type="button"
                                    disabled={cancelBusyOrderId === order.id}
                                    onClick={() => {
                                      setConfirmCancelId(null);
                                      onCancelOrder(order.id);
                                    }}
                                    className="rounded-lg bg-rose-500 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-400 disabled:opacity-50"
                                  >
                                    <span>{lang === "uz" ? "Ha, atmen" : "Yes, cancel"}</span>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmCancelId(null)}
                                    className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-slate-700"
                                  >
                                    <span>{lang === "uz" ? "Yo'q" : "No"}</span>
                                  </button>
                                </div>
                              </div>
                            ) : (
                              <>
                                <span className="inline-flex items-center gap-1 text-[11px] text-amber-300">
                                  <Clock className="h-3.5 w-3.5 shrink-0" />
                                  <span>
                                    {lang === "uz"
                                      ? `Bekor qilish vaqti: ${mm}:${ss}`
                                      : `Cancel left: ${mm}:${ss}`}
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  disabled={cancelBusyOrderId === order.id}
                                  onClick={() => setConfirmCancelId(order.id)}
                                  className="rounded-lg border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-semibold text-rose-300 hover:bg-rose-500/25 disabled:opacity-50"
                                >
                                  <span>
                                    {cancelBusyOrderId === order.id
                                      ? lang === "uz"
                                        ? "Bekor qilinmoqda..."
                                        : "Cancelling..."
                                      : lang === "uz"
                                      ? `Bekor qilish (${mm}:${ss})`
                                      : `Cancel (${mm}:${ss})`}
                                  </span>
                                </button>
                              </>
                            )
                          ) : (
                            <div className="flex w-full items-center justify-between gap-2 text-[11px] text-slate-400">
                              <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
                                <Lock className="h-3.5 w-3.5 text-slate-500" />
                                <span>
                                  {lang === "uz"
                                    ? "Bekor qilish yopilgan"
                                    : "Cancellation locked"}
                                </span>
                              </span>
                              <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
                                {lockReason}
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: Full-Focus Live OpenStreetMap & Couriers */}
      {view === "map" && <CampusLiveMap lang={lang} couriers={couriers} orders={orders} />}
    </section>
  );
}