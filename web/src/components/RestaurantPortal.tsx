"use client";

import { FormEvent, useState } from "react";
import { PlusCircle } from "lucide-react";
import { Restaurant, StorageType } from "@/lib/types";

interface RestaurantPortalProps {
  restaurants: Restaurant[];
  onPublishManual: (payload: {
    restaurantId: string;
    title: string;
    quantity: number;
    originalPrice: number;
    minPrice: number;
    minutesLeft: number;
    storageType: StorageType;
    allergens: string[];
  }) => void;
}

export function RestaurantPortal({ restaurants, onPublishManual }: RestaurantPortalProps) {
  const [restaurantId, setRestaurantId] = useState(restaurants[0]?.id ?? "rest-1");
  const [title, setTitle] = useState("Evening Chicken Shashlik Combo");
  const [quantity, setQuantity] = useState(8);
  const [originalPrice, setOriginalPrice] = useState(4.8);
  const [minutesLeft, setMinutesLeft] = useState(75);
  const [storageType, setStorageType] = useState<StorageType>("hot");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    onPublishManual({
      restaurantId,
      title: title.trim(),
      quantity: Math.max(1, quantity),
      originalPrice: Math.max(1.5, originalPrice),
      minPrice: Number((Math.max(1.5, originalPrice) * 0.3).toFixed(2)),
      minutesLeft: Math.max(20, minutesLeft),
      storageType,
      allergens: storageType === "bakery" ? ["halal", "gluten"] : ["halal"],
    });
    setTitle("");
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
            <h2 className="text-base font-semibold text-white">
              Quick Surplus Publish (Web Mirror of 20-sec Voice AI Call)
            </h2>
            <p className="text-xs text-slate-400">
              All batches require food safety storage condition &amp; expiry tracking.
            </p>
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
            placeholder="Dish name"
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white md:col-span-2"
          />
          <input
            type="number"
            min={1}
            max={50}
            value={quantity}
            onChange={(e) => setQuantity(Number(e.target.value))}
            placeholder="Portions"
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <input
            type="number"
            step="0.1"
            min={1.5}
            value={originalPrice}
            onChange={(e) => setOriginalPrice(Number(e.target.value))}
            placeholder="Base USD"
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          />
          <select
            value={storageType}
            onChange={(e) => setStorageType(e.target.value as StorageType)}
            className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs text-white"
          >
            <option value="hot">Hot Meal</option>
            <option value="bakery">Bakery</option>
            <option value="chilled">Chilled</option>
            <option value="ambient">Ambient</option>
          </select>
        </div>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-slate-400">
            Pickup closes in{" "}
            <input
              type="number"
              min={20}
              max={240}
              value={minutesLeft}
              onChange={(e) => setMinutesLeft(Number(e.target.value))}
              className="mx-1 w-16 rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-white"
            />
            minutes · Minimum floor auto-calculated at 30%
          </div>
          <button
            type="submit"
            className="rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Publish Live Batch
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
                {rest.freshnessScore}% Fresh
              </span>
            </div>
            <div className="mt-4 space-y-2 text-sm text-slate-300">
              <div className="flex justify-between">
                <span className="text-slate-400">Sunk-Cost Recovered</span>
                <span className="font-semibold text-emerald-400">
                  ${rest.totalRecoveredUsd.toFixed(2)}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Commission Rate</span>
                <span>{Math.round(rest.commissionRate * 100)}%</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">12-Mo Red Strikes</span>
                <span>{rest.redStrikes}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">Settlement</span>
                <span>24h Hold / Sunday Payout</span>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}
