"use client";

import { useEffect, useState } from "react";
import { ShieldCheck, X } from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";

interface CourierPledgeModalProps {
  lang: Lang;
  open: boolean;
  alreadyAccepted: boolean;
  onClose: () => void;
  onAccept: () => void;
}

export function CourierPledgeModal({
  lang,
  open,
  alreadyAccepted,
  onClose,
  onAccept,
}: CourierPledgeModalProps) {
  const t = I18N[lang].pledgeModal;
  const [checked, setChecked] = useState(alreadyAccepted);

  useEffect(() => {
    if (open) {
      setChecked(alreadyAccepted);
    }
  }, [open, alreadyAccepted]);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
            <h3 className="text-base font-bold text-white">{t.title}</h3>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <ul className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs text-slate-300">
          {t.items.map((item, idx) => (
            <li key={idx}>
              <strong
                className={
                  idx < 2 ? "text-emerald-400" : idx === 2 ? "text-amber-300" : "text-sky-300"
                }
              >
                {item.lead}
              </strong>{" "}
              {item.body}
            </li>
          ))}
        </ul>

        <label className="mt-4 flex cursor-pointer items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
            className="accent-emerald-500"
          />
          {t.agree}
        </label>

        <button
          type="button"
          disabled={!checked}
          onClick={() => {
            onAccept();
            onClose();
          }}
          className="mt-4 w-full rounded-xl bg-emerald-500 py-2.5 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:opacity-40"
        >
          {t.submit}
        </button>
      </div>
    </div>
  );
}