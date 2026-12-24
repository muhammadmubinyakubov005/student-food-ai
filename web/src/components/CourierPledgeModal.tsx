"use client";

import { useState } from "react";
import { ShieldCheck, X } from "lucide-react";

interface CourierPledgeModalProps {
  open: boolean;
  alreadyAccepted: boolean;
  onClose: () => void;
  onAccept: () => void;
}

export function CourierPledgeModal({
  open,
  alreadyAccepted,
  onClose,
  onAccept,
}: CourierPledgeModalProps) {
  const [checked, setChecked] = useState(alreadyAccepted);

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm">
      <div className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-emerald-400">
            <ShieldCheck className="h-5 w-5" />
            <h3 className="text-base font-bold text-white">Digital Courier Agreement</h3>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <ul className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/70 p-4 text-xs text-slate-300">
          <li>
            <strong className="text-emerald-400">1. Dual-Handshake Pickup:</strong> I will scan the restaurant Pickup QR code and count all items before departing.
          </li>
          <li>
            <strong className="text-emerald-400">2. PIN-First Golden Rule:</strong> I will verify the buyer&apos;s 4-digit secret Delivery PIN <em>before</em> handing over any meal.
          </li>
          <li>
            <strong className="text-amber-300">3. Financial Liability &amp; Dual-Lock:</strong> Unexcused non-delivery creates a meal debt equal to the order value and triggers a 6-month suspension. Access restores ONLY when <strong>both</strong> the 6-month period ends AND the debt reaches $0.00.
          </li>
          <li>
            <strong className="text-sky-300">4. Fair Appeal Right:</strong> If an emergency occurs or a buyer refuses to share the PIN, I can trigger the 30-sec Twilio Voice AI call and submit an appeal for human review.
          </li>
        </ul>

        <label className="mt-4 flex cursor-pointer items-center gap-2 text-xs text-slate-300">
          <input
            type="checkbox"
            checked={checked}
            onChange={(e) => setChecked(e.target.checked)}
            className="accent-emerald-500"
          />
          I agree to the Campus Runner Digital Pledge &amp; Accountability Rules.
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
          Sign Agreement &amp; Enable Runner Mode
        </button>
      </div>
    </div>
  );
}
