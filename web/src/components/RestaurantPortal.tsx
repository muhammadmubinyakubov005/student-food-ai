"use client";

import { FormEvent, useEffect, useState } from "react";
import { PlusCircle } from "lucide-react";
import {
  CurrencyCode,
  displayInputToUsd,
  formatMoney,
  usdToDisplayInput,
} from "@/lib/currency";
import { I18N, Lang } from "@/lib/i18n";
import { Restaurant, StorageType } from "@/lib/types";

interface RestaurantPortalProps {
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
  restaurants: Restaurant[];
  busy?: boolean;
  onPublishManual: (payload: {
    restaurantId: string;
    title: string;
    quantity: number;
    originalPrice: number;
    minPrice: number;
    minutesLeft: number;
    storageType: StorageType;
    dietaryTags: string[];
    allergens: string[];
  }) => void;
}

export function RestaurantPortal({
  lang,
  currency,
  uzsRate,
  restaurants,
  busy = false,
  onPublishManual,
}: RestaurantPortalProps) {
  const t = I18N[lang];
  const [restaurantId, setRestaurantId] = useState(restaurants[0]?.id ?? "rest-1");
  const [title, setTitle] = useState("Evening Chicken Shashlik Combo");
  const [quantity, setQuantity] = useState(8);
  const [priceInput, setPriceInput] = useState<number>(() =>
    usdToDisplayInput(4.8, currency, uzsRate)
  );
  const [minutesLeft, setMinutesLeft] = useState(75);
  const [storageType, setStorageType] = useState<StorageType>("hot");
  const [isHalal, setIsHalal] = useState(false);
  const [selectedAllergens, setSelectedAllergens] = useState<string[]>([]);

  const allergenOptions = [
    { key: "gluten", uz: "Glyuten", en: "Gluten" },
    { key: "dairy", uz: "Sut mahsulotlari", en: "Dairy" },
    { key: "nuts", uz: "Yong'oq", en: "Nuts" },
    { key: "eggs", uz: "Tuxum", en: "Eggs" },
  ];

  const toggleAllergen = (key: string) => {
    setSelectedAllergens((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]
    );
  };

  useEffect(() => {
    setPriceInput(usdToDisplayInput(4.8, currency, uzsRate));
  }, [currency, uzsRate]);

  useEffect(() => {
    if (restaurants.length > 0 && !restaurants.some((r) => r.id === restaurantId)) {
      setRestaurantId(restaurants[0].id);
    }
  }, [restaurants, restaurantId]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    const safeQty = Number.isFinite(quantity) ? Math.max(1, Math.min(50, quantity)) : 8;
    const convertedUsd = displayInputToUsd(priceInput, currency, uzsRate);
    const safePrice = Number.isFinite(convertedUsd) ? Math.max(1.5, convertedUsd) : 4.0;
    const safeMins = Number.isFinite(minutesLeft) ? Math.max(20, Math.min(240, minutesLeft)) : 75;
    onPublishManual({
      restaurantId,
      title: title.trim(),
      quantity: safeQty,
      originalPrice: safePrice,
      minPrice: Number((safePrice * 0.3).toFixed(2)),
      minutesLeft: safeMins,
      storageType,
      dietaryTags: isHalal ? ["halal"] : [],
      allergens: selectedAllergens,
    });
    setTitle("");
    setIsHalal(false);
    setSelectedAllergens([]);
  };

  return (
    <section className="space-y-6">
      <form
        onSubmit={handleSubmit}
        className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5"
      >
        <div className="mb-4 flex items-center gap-2">
          <PlusCircle className="h-5 w-5 text-emerald-400" />
          <div>
            <h2 className="text-base font-semibold text-white">{t.restaurantFormTitle}</h2>
            <p className="text-xs text-slate-400">{t.restaurantFormSub}</p>
          </div>
        </div>
        <div className="grid gap-3 md:grid-cols-6">
          <select
            value={restaurantId}
            onChange={(e) => setRestaurantId(e.target.value)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          >
            {restaurants.map((r) => (
              <option key={r.id} value={r.id}>
                {r.name}
              </option>
            ))}
          </select>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t.dishPlaceholder}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white md:col-span-2"
          />
          <input
            type="number"
            min={1}
            max={50}
            value={quantity}
            onChange={(e) => setQuantity(Number(e.target.value) || 1)}
            placeholder={t.portionsPlaceholder}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <input
            type="number"
            step={currency === "UZS" ? "1000" : "0.1"}
            min={currency === "UZS" ? 15000 : 1.5}
            value={priceInput}
            onChange={(e) =>
              setPriceInput(Number(e.target.value) || (currency === "UZS" ? 15000 : 1.5))
            }
            placeholder={
              currency === "UZS"
                ? lang === "uz"
                  ? "Asl narx (so'm)"
                  : "Base price (UZS)"
                : t.basePricePlaceholder
            }
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <select
            value={storageType}
            onChange={(e) => setStorageType(e.target.value as StorageType)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          >
            <option value="hot">{t.storageOptions.hot}</option>
            <option value="bakery">{t.storageOptions.bakery}</option>
            <option value="chilled">{t.storageOptions.chilled}</option>
            <option value="ambient">{t.storageOptions.ambient}</option>
          </select>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-3 text-xs">
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-emerald-300">
            <input
              type="checkbox"
              checked={isHalal}
              onChange={(e) => setIsHalal(e.target.checked)}
              className="accent-emerald-500"
            />
            <span>{lang === "uz" ? "Halol (parhez belgisi)" : "Halal (dietary)"}</span>
          </label>
          <span className="text-slate-500">|</span>
          <span className="text-slate-400">
            {lang === "uz" ? "Allergenlar:" : "Allergens:"}
          </span>
          {allergenOptions.map((opt) => (
            <button
              key={opt.key}
              type="button"
              onClick={() => toggleAllergen(opt.key)}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                selectedAllergens.includes(opt.key)
                  ? "border border-amber-500/50 bg-amber-500/20 text-amber-200"
                  : "border border-slate-700 bg-slate-950 text-slate-400 hover:bg-slate-800"
              }`}
            >
              <span>{lang === "uz" ? opt.uz : opt.en}</span>
            </button>
          ))}
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-400">
            {t.pickupClosesIn}{" "}
            <input
              type="number"
              min={20}
              max={240}
              value={minutesLeft}
              onChange={(e) => setMinutesLeft(Number(e.target.value) || 60)}
              className="mx-1 w-16 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-white"
            />
            {t.minutesFloorHint}
          </div>
          <button
            type="submit"
            disabled={busy || !title.trim()}
            className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-50"
          >
            {busy ? t.publishingBatchBtn : t.publishBatchBtn}
          </button>
        </div>
      </form>

      <div className="grid gap-5 md:grid-cols-3">
        {restaurants.map((rest) => (
          <div
            key={rest.id}
            className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5"
          >
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-lg font-semibold text-white">{rest.name}</h3>
                <p className="text-xs text-slate-400">
                  {rest.category} · {rest.campusZone}
                </p>
              </div>
              <span className="rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-semibold text-emerald-400">
                {rest.freshnessScore}% {t.freshBadge}
              </span>
            </div>
            <div className="mt-4 space-y-2 text-sm text-slate-300">
              <div className="flex justify-between">
                <span className="text-slate-400">{t.sunkCostRecovered}</span>
                <span className="font-semibold text-emerald-400">
                  {formatMoney(rest.totalRecoveredUsd, currency, uzsRate)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{t.commissionRate}</span>
                <span>{Math.round(rest.commissionRate * 100)}%</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{t.redStrikesLabel}</span>
                <span>{rest.redStrikes}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{t.settlementLabel}</span>
                <span>{t.settlementValue}</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}