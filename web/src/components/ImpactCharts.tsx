"use client";

import { Leaf, Store, TrendingUp } from "lucide-react";
import { CurrencyCode, formatMoney } from "@/lib/currency";
import { Lang } from "@/lib/i18n";
import { ImpactMetrics, Restaurant } from "@/lib/types";

interface ImpactChartsProps {
  impact: ImpactMetrics;
  restaurants: Restaurant[];
  lang: Lang;
  currency: CurrencyCode;
  uzsRate: number;
}

export function ImpactCharts({
  impact,
  restaurants,
  lang,
  currency,
  uzsRate,
}: ImpactChartsProps) {
  const goal = 500;
  const pct = Math.min(100, Math.round((impact.totalMealsRescued / goal) * 100));
  const r = 42;
  const circumference = 2 * Math.PI * r;
  const strokeDashoffset = circumference - (pct / 100) * circumference;

  const econItems = [
    {
      label: lang === "uz" ? "Talabalar tejadi" : "Student Savings",
      val: impact.totalStudentSavingsUsd,
      color: "bg-amber-400",
    },
    {
      label: lang === "uz" ? "Restoran daromadi" : "Restaurant Recovery",
      val: impact.totalRestaurantRecoveredUsd,
      color: "bg-emerald-400",
    },
    {
      label: lang === "uz" ? "Kuryer daromadi" : "Courier Earnings",
      val: impact.totalCourierEarningsUsd,
      color: "bg-sky-400",
    },
  ];
  const maxEcon = Math.max(1, ...econItems.map((i) => i.val));

  return (
    <div className="grid gap-4 lg:grid-cols-3">
      {/* 1. Circular Rescue Goal Ring */}
      <div className="flex flex-col items-center justify-center rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="mb-3 flex w-full items-center gap-2 text-xs font-semibold text-emerald-300">
          <Leaf className="h-4 w-4" />
          <span>{lang === "uz" ? "Oziq-ovqat qutqarish rejasi" : "Meal Rescue Goal"}</span>
        </div>
        <div className="relative flex h-28 w-28 items-center justify-center">
          <svg className="h-28 w-28 -rotate-90" viewBox="0 0 100 100">
            <circle
              cx="50"
              cy="50"
              r={r}
              fill="none"
              stroke="#1e293b"
              strokeWidth="10"
            />
            <circle
              cx="50"
              cy="50"
              r={r}
              fill="none"
              stroke="#10b981"
              strokeWidth="10"
              strokeLinecap="round"
              strokeDasharray={circumference}
              strokeDashoffset={strokeDashoffset}
            />
          </svg>
          <div className="absolute text-center">
            <div className="text-xl font-bold text-white">{pct}%</div>
            <div className="text-[10px] text-slate-400">
              {impact.totalMealsRescued}/{goal}
            </div>
          </div>
        </div>
        <div className="mt-3 flex w-full justify-between text-[11px] text-slate-400">
          <span>
            {impact.totalFoodKgRescued} kg {lang === "uz" ? "saqlandi" : "saved"}
          </span>
          <span>{impact.totalCo2KgPrevented} kg CO₂</span>
        </div>
      </div>

      {/* 2. Economic Distribution Bars */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="mb-4 flex items-center gap-2 text-xs font-semibold text-sky-300">
          <TrendingUp className="h-4 w-4" />
          <span>{lang === "uz" ? "Iqtisodiy qiymat taqsimoti" : "Economic Value Split"}</span>
        </div>
        <div className="space-y-4">
          {econItems.map((item) => {
            const widthPct = Math.max(8, Math.round((item.val / maxEcon) * 100));
            return (
              <div key={item.label} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-300">{item.label}</span>
                  <span className="font-semibold text-white">
                    {formatMoney(item.val, currency, uzsRate)}
                  </span>
                </div>
                <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full ${item.color} transition-all`}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 3. Partner Freshness Ranking */}
      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <div className="mb-4 flex items-center gap-2 text-xs font-semibold text-amber-300">
          <Store className="h-4 w-4" />
          <span>{lang === "uz" ? "Restoran yangilik reytingi" : "Restaurant Freshness"}</span>
        </div>
        <div className="space-y-3">
          {restaurants.slice(0, 4).map((rest) => {
            const score = Math.max(0, Math.min(100, rest.freshnessScore));
            const barColor =
              score >= 95 ? "bg-emerald-400" : score >= 85 ? "bg-amber-400" : "bg-rose-400";
            return (
              <div key={rest.id} className="space-y-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="truncate pr-2 text-slate-300">{rest.name}</span>
                  <span className="shrink-0 font-mono font-semibold text-emerald-300">
                    {score.toFixed(1)}%
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full ${barColor}`}
                    style={{ width: `${score}%` }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
