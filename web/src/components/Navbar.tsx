"use client";

import { Bike, ShieldCheck, Sparkles, Store, Users } from "lucide-react";
import { RoleTab } from "@/lib/types";

interface NavbarProps {
  activeTab: RoleTab;
  onSelectTab: (tab: RoleTab) => void;
}

const TABS: Array<{ id: RoleTab; label: string; icon: typeof Users }> = [
  { id: "student", label: "Student", icon: Users },
  { id: "restaurant", label: "Restaurant", icon: Store },
  { id: "courier", label: "Campus Runner", icon: Bike },
  { id: "admin", label: "Admin & Impact", icon: ShieldCheck },
];

export function Navbar({ activeTab, onSelectTab }: NavbarProps) {
  return (
    <header className="mb-6 flex flex-col gap-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-5 backdrop-blur md:flex-row md:items-center md:justify-between">
      <div>
        <div className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-400">
          <Sparkles className="h-3.5 w-3.5" /> Twilio Voice AI Hackathon · 3-Sided Campus Economy
        </div>
        <h1 className="text-2xl font-bold tracking-tight text-white sm:text-3xl">
          Student Food AI
        </h1>
        <p className="mt-1 text-sm text-slate-400">
          Fresh evening surplus food for verified students · 20-sec Voice AI listing · Student Runner batch delivery
        </p>
      </div>
      <nav className="flex flex-wrap gap-2" aria-label="Role selector">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => onSelectTab(id)}
            className={`flex items-center gap-2 rounded-xl px-4 py-2 text-sm font-medium transition ${
              activeTab === id
                ? "bg-emerald-500 text-slate-950 shadow-lg shadow-emerald-500/20"
                : "border border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800"
            }`}
          >
            <Icon className="h-4 w-4" />
            {label}
          </button>
        ))}
      </nav>
    </header>
  );
}
