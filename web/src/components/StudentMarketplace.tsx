"use client";

import { useMemo, useState } from "react";
import {
  Clock,
  Leaf,
  Lock,
  MapPin,
  MessageSquare,
  QrCode,
  Search,
  ShoppingBag,
  UtensilsCrossed,
} from "lucide-react";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { I18N, Lang } from "@/lib/i18n";
import { CourierProfile, FoodBatch, OrderItem } from "@/lib/types";
import { CampusLiveMap } from "./CampusLiveMap";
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
  onToggleContainer: (checked: boolean) => void;
  onReserve: (batchId: string, mode: "self_pickup" | "student_delivery") => void;
  onSendOrderPinSms: (order: OrderItem) => void;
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
  onToggleContainer,
  onReserve,
  onSendOrderPinSms,
}: StudentMarketplaceProps) {
  const t = I18N[lang];
  const [view, setView] = useState<StudentView>("meals");
  const [searchQuery, setSearchQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState<FilterKey>("all");
  const [sortBy, setSortBy] = useState<SortKey>("price");

  const onlineCouriersCount = couriers.filter((c) => c.isOnline).length;
  const maxDiscount = batches.reduce((acc, b) => Math.max(acc, b.discountPercent), 0);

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
        if (activeFilter === "halal") return b.allergens.some((a) => a.toLowerCase() === "halal");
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
    <section className="space-y-5">
      {/* Visual Student Summary Strip */}
      <div className="grid grid-cols-3 gap-2.5 sm:gap-3">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/75 p-3 text-center sm:p-4 sm:text-left">
          <div className="text-xl font-bold text-emerald-400 sm:text-2xl">{batches.length}</div>
          <div className="text-[11px] text-slate-400">
            {lang === "uz" ? "Faol takliflar" : "Active Drops"}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/75 p-3 text-center sm:p-4 sm:text-left">
          <div className="text-xl font-bold text-amber-300 sm:text-2xl">-{maxDiscount}%</div>
          <div className="text-[11px] text-slate-400">
            {lang === "uz" ? "Maksimal chegirma" : "Top Discount"}
          </div>
        </div>
        <div className="rounded-2xl border border-slate-800 bg-slate-900/75 p-3 text-center sm:p-4 sm:text-left">
          <div className="text-xl font-bold text-sky-400 sm:text-2xl">{orders.length}</div>
          <div className="text-[11px] text-slate-400">
            {lang === "uz" ? "Buyurtmalarim" : "My Orders"}
          </div>
        </div>
      </div>

      {/* Compact 3-Step Guide */}
      <div className="grid gap-2 sm:grid-cols-3">
        {t.studentTabs.guideSteps.map((step, i) => (
          <div
            key={step}
            className="flex items-center gap-2 rounded-xl border border-slate-800/90 bg-slate-900/50 px-3.5 py-2 text-xs font-medium text-slate-300"
          >
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
            <span>{step}</span>
            {i === 2 && (
              <span className="ml-auto rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                {onlineCouriersCount} {t.map.onlineCouriers}
              </span>
            )}
          </div>
        ))}
      </div>

      {/* Focused Student Sub-Navigation */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setView("meals")}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
              view === "meals"
                ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
                : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
            }`}
          >
            <UtensilsCrossed className="h-3.5 w-3.5" />
            {t.studentTabs.meals} ({batches.length})
          </button>
          <button
            type="button"
            onClick={() => setView("orders")}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
              view === "orders"
                ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
                : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
            }`}
          >
            <ShoppingBag className="h-3.5 w-3.5" />
            {t.studentTabs.orders} ({orders.length})
          </button>
          <button
            type="button"
            onClick={() => setView("map")}
            className={`inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-semibold transition ${
              view === "map"
                ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
                : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
            }`}
          >
            <MapPin className="h-3.5 w-3.5" />
            {t.studentTabs.map} ({onlineCouriersCount})
          </button>
        </div>

        {view === "meals" && (
          <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-300">
            <input
              type="checkbox"
              checked={ownContainer}
              onChange={(e) => onToggleContainer(e.target.checked)}
              className="accent-emerald-500"
            />
            <Leaf className="h-4 w-4" /> {t.ecoBonus}
          </label>
        )}
      </div>

      {/* VIEW 1: Surplus Meals Catalog */}
      {view === "meals" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="relative min-w-[220px] flex-1">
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

            <div className="flex items-center gap-2 text-xs text-slate-400">
              <span>{t.sortLabel}</span>
              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
                className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
              >
                <option value="price">{t.sortOptions.price}</option>
                <option value="time">{t.sortOptions.time}</option>
                <option value="distance">{t.sortOptions.distance}</option>
              </select>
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
                        <span className="rounded-lg bg-slate-800 px-2 py-1 text-sky-300">
                          {batch.allergens.join(", ")}
                        </span>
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
                        onClick={() => {
                          onReserve(batch.id, "self_pickup");
                          setView("orders");
                        }}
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
                        onClick={() => {
                          onReserve(batch.id, "student_delivery");
                          setView("orders");
                        }}
                        className="rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
                      >
                        {t.studentDelivery} (+{formatMoney(0.45, currency, uzsRate)})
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
              {orders.map((order) => (
                <div
                  key={order.id}
                  className="flex flex-col justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-semibold text-sky-400">
                        {order.orderCode} · {order.status.toUpperCase()}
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
                    </div>
                    <div className="text-right">
                      <div className="text-sm font-bold text-white">
                        {formatMoney(order.totalPaidUsd, currency, uzsRate)}
                      </div>
                      <div className="text-[11px] text-amber-300">
                        {t.escrowLabel}: {order.escrowStatus}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-2.5">
                    <div className="flex flex-wrap items-center gap-3">
                      <span className="inline-flex items-center gap-1 text-slate-300">
                        <QrCode className="h-3.5 w-3.5 text-emerald-400" />
                        {t.pickupQrLabel}:{" "}
                        <strong className="font-mono">{order.pickupQrCode}</strong>
                      </span>
                      <span className="inline-flex items-center gap-1 text-slate-300">
                        <Lock className="h-3.5 w-3.5 text-sky-400" />
                        {t.secretPinLabel}:{" "}
                        <strong className="font-mono text-emerald-400">{order.deliveryPin}</strong>
                      </span>
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => setView("map")}
                        className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/25"
                      >
                        <MapPin className="h-3 w-3" /> {t.studentTabs.trackOnMap}
                      </button>
                      <button
                        type="button"
                        disabled={smsBusyOrderId === order.id}
                        onClick={() => onSendOrderPinSms(order)}
                        className="inline-flex items-center gap-1 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
                      >
                        <MessageSquare className="h-3 w-3" />
                        {smsBusyOrderId === order.id ? t.sendingSms : t.sendPinSms}
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: Full-Focus Live OpenStreetMap & Couriers */}
      {view === "map" && <CampusLiveMap lang={lang} couriers={couriers} orders={orders} />}
    </section>
  );
}