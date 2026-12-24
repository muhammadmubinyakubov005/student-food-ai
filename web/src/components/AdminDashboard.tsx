"use client";

import { Bike, CheckCircle2, Leaf, Sparkles, Store, Wallet } from "lucide-react";
import { DisputeCase, ImpactMetrics } from "@/lib/types";

interface AdminDashboardProps {
  impact: ImpactMetrics;
  disputes: DisputeCase[];
}

export function AdminDashboard({ impact, disputes }: AdminDashboardProps) {
  const kpis = [
    { label: "Meals Rescued", value: String(impact.totalMealsRescued), icon: CheckCircle2, color: "text-emerald-400" },
    { label: "Food Saved (kg)", value: `${impact.totalFoodKgRescued} kg`, icon: Leaf, color: "text-emerald-400" },
    { label: "CO₂ Prevented", value: `${impact.totalCo2KgPrevented} kg`, icon: Sparkles, color: "text-sky-400" },
    { label: "Student Savings", value: `$${impact.totalStudentSavingsUsd.toFixed(2)}`, icon: Wallet, color: "text-amber-300" },
    { label: "Merchant Recovered", value: `$${impact.totalRestaurantRecoveredUsd.toFixed(2)}`, icon: Store, color: "text-emerald-300" },
    { label: "Student Courier Income", value: `$${impact.totalCourierEarningsUsd.toFixed(2)}`, icon: Bike, color: "text-sky-300" },
  ];

  return (
    <section className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {kpis.map((m) => (
          <div key={m.label} className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
            <m.icon className={`mb-2 h-5 w-5 ${m.color}`} />
            <div className="text-2xl font-bold text-white">{m.value}</div>
            <div className="text-xs text-slate-400">{m.label}</div>
          </div>
        ))}
      </div>

      <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-5">
        <h3 className="mb-3 text-base font-semibold text-white">
          Trust, Anti-Collusion &amp; Appeal Review Queue
        </h3>
        <div className="space-y-3">
          {disputes.map((d) => (
            <div key={d.id} className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  {d.orderCode} · Target: {d.targetRole} · {d.category}
                </span>
                <span
                  className={`rounded-full px-2 py-0.5 font-semibold ${
                    d.collusionFlag ? "bg-amber-500/20 text-amber-300" : "bg-sky-500/20 text-sky-300"
                  }`}
                >
                  {d.collusionFlag ? "Collusion Cluster (0.1x Weight)" : "Human Review"}
                </span>
              </div>
              <p className="mt-1.5 text-slate-400">{d.description}</p>
              <div className="mt-2 flex flex-wrap gap-4 text-slate-300">
                <span>Cross-Buyer Fresh: <strong>{d.crossBuyerFreshYes}</strong></span>
                <span>Issue: <strong>{d.crossBuyerFreshNo}</strong></span>
                <span>Appeal: <strong>{d.appealState}</strong></span>
              </div>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
