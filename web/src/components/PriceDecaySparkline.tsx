"use client";

import { calculateDynamicPrice } from "@/lib/pricing";

interface PriceDecaySparklineProps {
  originalPrice: number;
  minPrice: number;
  totalWindowMinutes: number;
  currentMinutesLeft: number;
  initialQty: number;
  remainingQty: number;
}

export function PriceDecaySparkline({
  originalPrice,
  minPrice,
  totalWindowMinutes,
  currentMinutesLeft,
  initialQty,
  remainingQty,
}: PriceDecaySparklineProps) {
  const width = 128;
  const height = 28;
  const padY = 4;
  const steps = 8;
  const range = Math.max(0.01, originalPrice - minPrice);

  const points: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const minsLeft = totalWindowMinutes * (1 - i / steps);
    const { currentPrice } = calculateDynamicPrice(
      originalPrice,
      minPrice,
      totalWindowMinutes,
      minsLeft,
      initialQty,
      remainingQty
    );
    const x = (i / steps) * width;
    const norm = (currentPrice - minPrice) / range;
    const y = padY + (1 - norm) * (height - padY * 2);
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  }

  const ratioElapsed = Math.max(
    0,
    Math.min(1, 1 - currentMinutesLeft / Math.max(1, totalWindowMinutes))
  );
  const current = calculateDynamicPrice(
    originalPrice,
    minPrice,
    totalWindowMinutes,
    currentMinutesLeft,
    initialQty,
    remainingQty
  );
  const dotX = ratioElapsed * width;
  const dotY = padY + (1 - (current.currentPrice - minPrice) / range) * (height - padY * 2);

  return (
    <div className="flex items-center gap-2">
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        className="overflow-visible"
        aria-label="Dynamic price decay curve"
      >
        <polyline
          fill="none"
          stroke="rgba(52,211,153,0.45)"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={points.join(" ")}
        />
        <circle cx={dotX} cy={dotY} r="3.5" fill="#10b981" stroke="#020617" strokeWidth="1.5" />
      </svg>
      <span className="text-[10px] font-medium text-slate-400">decay</span>
    </div>
  );
}
