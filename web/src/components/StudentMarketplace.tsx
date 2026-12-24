"use client";

import { Clock, Leaf } from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";
import { FoodBatch } from "@/lib/types";
import { PriceDecaySparkline } from "./PriceDecaySparkline";

export interface PricedFoodBatch extends FoodBatch {
  effectiveMinLeft: number;
  currentPrice: number;
  discountPercent: number;
  tierLabel: "Early Rescue" | "Evening Drop" | "Flash Clearance";
}

interface StudentMarketplaceProps {
  batches: PricedFoodBatch[];
  lang: Lang;
  ownContainer: boolean;
  courierOnline: boolean;
  onToggleContainer: (checked: boolean) => void;
  onReserve: (batchId: string, mode: "self_pickup" | "student_delivery") => void;
}

export function StudentMarketplace({
  batches,
  lang,
  ownContainer,
  courierOnline,
  onToggleContainer,
  onReserve,
}: StudentMarketplaceProps) {
  const t = I18N[lang];

  return (
    <section className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-white">{t.studentHeading}</h2>
          <p className="text-xs text-slate-400">{t.studentSub}</p>
        </div>
        <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-300">
          <input
            type="checkbox"
            checked={ownContainer}
            onChange={(e) => onToggleContainer(e.target.checked)}
            className="accent-emerald-500"
          />
          <Leaf className="h-4 w-4" /> {t.ecoBonus}
        </label>
      </div>

      <div className="grid gap-4 md:grid-cols-2">
        {batches.map((batch) => (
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
                    {batch.restaurantName} · {batch.walkMinutes} min walk · Freshness {batch.freshnessScore}%
                  </p>
                </div>
                <div className="text-right">
                  <div className="text-2xl font-bold text-emerald-400">
                    ${batch.currentPrice.toFixed(2)}
                  </div>
                  <div className="text-xs text-slate-500 line-through">
                    ${batch.originalPrice.toFixed(2)}
                  </div>
                </div>
              </div>

              <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5 text-xs">
                  <span className="rounded-lg bg-slate-800 px-2 py-1 text-slate-300">
                    <Clock className="mr-1 inline h-3 w-3 text-amber-400" /> {batch.effectiveMinLeft}m left
                  </span>
                  <span className="rounded-lg bg-slate-800 px-2 py-1 text-slate-300">
                    Cooked {batch.cookedAt} · Exp {batch.expiresAt}
                  </span>
                  <span className="rounded-lg bg-slate-800 px-2 py-1 capitalize text-slate-300">
                    Storage: {batch.storageType}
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
                {batch.remainingQty} / {batch.initialQty} left · Floor ${batch.minPrice.toFixed(2)}
              </span>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={batch.remainingQty <= 0}
                  onClick={() => onReserve(batch.id, "self_pickup")}
                  className="rounded-xl bg-emerald-500 px-3 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
                >
                  {t.selfPickup} {ownContainer ? "(-5%)" : "($0 fee)"}
                </button>
                <button
                  type="button"
                  disabled={batch.remainingQty <= 0 || !courierOnline}
                  onClick={() => onReserve(batch.id, "student_delivery")}
                  className="rounded-xl border border-sky-500/40 bg-sky-500/15 px-3 py-2 text-xs font-semibold text-sky-300 hover:bg-sky-500/25 disabled:opacity-40"
                >
                  {t.studentDelivery}
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
