"use client";

import { useEffect, useState } from "react";
import { Bike, CheckCircle2, Clock, Footprints, MapPin, Navigation, Star } from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";
import { CourierProfile, OrderItem } from "@/lib/types";

interface CampusLiveMapProps {
  lang: Lang;
  couriers: CourierProfile[];
  orders: OrderItem[];
}

interface Coord {
  x: number;
  y: number;
  label: string;
}

const RESTAURANT_COORDS: Record<string, Coord> = {
  "Central Choyxona": { x: 135, y: 120, label: "Central Choyxona" },
  "Campus Bakery & Pastry": { x: 255, y: 58, label: "Campus Bakery" },
  "Dorm Cafe Express": { x: 350, y: 205, label: "Dorm Cafe" },
  "Tashkent Osh Markazi": { x: 165, y: 238, label: "Tashkent Osh" },
};

const DORM_COORDS: Record<string, Coord> = {
  "Dorm #1": { x: 515, y: 78, label: "Dorm #1" },
  "Dorm #2": { x: 535, y: 165, label: "Dorm #2" },
  "Dorm #3": { x: 495, y: 242, label: "Dorm #3" },
};

const COURIER_IDLE_SPOTS: Record<string, { x: number; y: number }> = {
  "cour-1": { x: 205, y: 132 },
  "cour-2": { x: 420, y: 192 },
};

function resolveDorm(dormText: string): Coord {
  if (dormText.includes("Dorm #1")) return DORM_COORDS["Dorm #1"];
  if (dormText.includes("Dorm #2")) return DORM_COORDS["Dorm #2"];
  return DORM_COORDS["Dorm #3"];
}

function resolveRestaurant(name: string): Coord {
  return RESTAURANT_COORDS[name] ?? RESTAURANT_COORDS["Central Choyxona"];
}

export function CampusLiveMap({ lang, couriers, orders }: CampusLiveMapProps) {
  const t = I18N[lang].map;
  const [selectedOrderId, setSelectedOrderId] = useState<string>(orders[0]?.id ?? "");

  useEffect(() => {
    if (orders.length > 0 && !orders.some((o) => o.id === selectedOrderId)) {
      setSelectedOrderId(orders[0].id);
    }
  }, [orders, selectedOrderId]);

  const activeOrder = orders.find((o) => o.id === selectedOrderId) ?? orders[0] ?? null;
  const onlineCount = couriers.filter((c) => c.isOnline).length;

  const restCoord = activeOrder
    ? resolveRestaurant(activeOrder.restaurantName)
    : RESTAURANT_COORDS["Central Choyxona"];
  const dormCoord = activeOrder ? resolveDorm(activeOrder.studentDorm) : DORM_COORDS["Dorm #3"];

  // Midpoint bent along campus walkway so route looks natural on grid
  const midX = Math.round((restCoord.x + dormCoord.x) / 2);
  const midY = Math.round((restCoord.y + dormCoord.y) / 2) - 18;
  const routePath = `M ${restCoord.x} ${restCoord.y} Q ${midX} ${midY} ${dormCoord.x} ${dormCoord.y}`;

  // Runner live position along the route based on order status
  let runnerProgress = 0.14;
  let etaMin = 9;
  let stepIndex = 0;

  if (activeOrder) {
    if (activeOrder.status === "reserved" || activeOrder.status === "batched_for_courier") {
      runnerProgress = 0;
      etaMin = 12;
      stepIndex = 0;
    } else if (activeOrder.status === "courier_assigned") {
      runnerProgress = 0.16;
      etaMin = 7;
      stepIndex = 1;
    } else if (activeOrder.status === "picked_up") {
      runnerProgress = 0.58;
      etaMin = 4;
      stepIndex = 2;
    } else if (activeOrder.status === "delivered") {
      runnerProgress = 1.0;
      etaMin = 0;
      stepIndex = 3;
    } else {
      runnerProgress = 0.55;
      etaMin = 5;
      stepIndex = 2;
    }
  }

  // Quadratic bezier evaluation for exact runner pin position
  const inv = 1 - runnerProgress;
  const runnerX = Math.round(
    inv * inv * restCoord.x + 2 * inv * runnerProgress * midX + runnerProgress * runnerProgress * dormCoord.x
  );
  const runnerY = Math.round(
    inv * inv * restCoord.y + 2 * inv * runnerProgress * midY + runnerProgress * runnerProgress * dormCoord.y
  );

  const steps = [
    t.steps.reserved,
    t.steps.assigned,
    t.steps.pickedUp,
    t.steps.delivered,
  ];

  return (
    <div className="rounded-2xl border border-emerald-500/25 bg-slate-900/75 p-5">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Navigation className="h-4 w-4 text-emerald-400" />
            <h3 className="text-base font-semibold text-white">{t.title}</h3>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
              <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
              {onlineCount} {t.onlineCouriers}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">{t.subtitle}</p>
        </div>

        {orders.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-slate-400">{t.selectOrder}</span>
            {orders.slice(0, 4).map((o) => (
              <button
                key={o.id}
                type="button"
                onClick={() => setSelectedOrderId(o.id)}
                className={`rounded-lg px-2.5 py-1 font-mono text-[11px] font-semibold transition ${
                  activeOrder?.id === o.id
                    ? "bg-emerald-500 text-slate-950"
                    : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                }`}
              >
                {o.orderCode}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Interactive SVG Campus Map */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/90">
        <svg viewBox="0 0 640 300" className="h-60 w-full sm:h-72" role="img" aria-label={t.title}>
          <defs>
            <linearGradient id="campusRouteGrad" x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="#10b981" />
              <stop offset="100%" stopColor="#38bdf8" />
            </linearGradient>
          </defs>

          {/* Subtle Campus Background */}
          <rect x="0" y="0" width="640" height="300" fill="#090f1d" />

          {/* Campus Park Quad */}
          <rect x="235" y="102" width="165" height="92" rx="14" fill="#0b241d" stroke="#134e3a" strokeWidth="1.5" />
          <text x="317" y="152" textAnchor="middle" fill="#34d399" fontSize="10" fontWeight="600" opacity="0.65">
            MAIN CAMPUS QUAD
          </text>

          {/* Road & Walkway Grid */}
          <g stroke="#1e293b" strokeWidth="6" strokeLinecap="round">
            <line x1="20" y1="82" x2="620" y2="82" />
            <line x1="20" y1="212" x2="620" y2="212" />
            <line x1="195" y1="15" x2="195" y2="285" />
            <line x1="445" y1="15" x2="445" y2="285" />
          </g>
          <g stroke="#334155" strokeWidth="1" strokeDasharray="4 6">
            <line x1="20" y1="82" x2="620" y2="82" />
            <line x1="20" y1="212" x2="620" y2="212" />
            <line x1="195" y1="15" x2="195" y2="285" />
            <line x1="445" y1="15" x2="445" y2="285" />
          </g>

          {/* Zone Labels */}
          <text x="255" y="24" textAnchor="middle" fill="#64748b" fontSize="9" fontWeight="600">
            NORTH GATE
          </text>
          <text x="165" y="286" textAnchor="middle" fill="#64748b" fontSize="9" fontWeight="600">
            SOUTH GATE
          </text>
          <text x="515" y="28" textAnchor="middle" fill="#64748b" fontSize="9" fontWeight="600">
            STUDENT DORMS
          </text>

          {/* Active Route Line */}
          {activeOrder && (
            <>
              <path
                d={routePath}
                fill="none"
                stroke="url(#campusRouteGrad)"
                strokeWidth="4"
                strokeLinecap="round"
                opacity="0.28"
              />
              <path
                d={routePath}
                fill="none"
                stroke="url(#campusRouteGrad)"
                strokeWidth="2.5"
                strokeDasharray="7 6"
                strokeLinecap="round"
              >
                <animate attributeName="stroke-dashoffset" from="26" to="0" dur="1.4s" repeatCount="indefinite" />
              </path>
            </>
          )}

          {/* Restaurant Pins */}
          {Object.entries(RESTAURANT_COORDS).map(([name, c]) => {
            const isTarget = activeOrder?.restaurantName === name;
            return (
              <g key={name}>
                {isTarget && (
                  <circle cx={c.x} cy={c.y} r="17" fill="#10b981" opacity="0.22">
                    <animate attributeName="r" values="12;20;12" dur="2s" repeatCount="indefinite" />
                    <animate attributeName="opacity" values="0.35;0.08;0.35" dur="2s" repeatCount="indefinite" />
                  </circle>
                )}
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={isTarget ? 10 : 7}
                  fill={isTarget ? "#10b981" : "#1e293b"}
                  stroke={isTarget ? "#ecfdf5" : "#10b981"}
                  strokeWidth="2"
                />
                <text
                  x={c.x}
                  y={c.y + 22}
                  textAnchor="middle"
                  fill={isTarget ? "#6ee7b7" : "#94a3b8"}
                  fontSize={isTarget ? "10.5" : "9"}
                  fontWeight={isTarget ? "700" : "500"}
                >
                  {c.label}
                </text>
              </g>
            );
          })}

          {/* Dorm Pins */}
          {Object.entries(DORM_COORDS).map(([name, c]) => {
            const isDest = Boolean(activeOrder && activeOrder.studentDorm.includes(name));
            return (
              <g key={name}>
                {isDest && (
                  <circle cx={c.x} cy={c.y} r="16" fill="#38bdf8" opacity="0.24">
                    <animate attributeName="r" values="12;20;12" dur="2s" repeatCount="indefinite" />
                    <animate attributeName="opacity" values="0.35;0.08;0.35" dur="2s" repeatCount="indefinite" />
                  </circle>
                )}
                <rect
                  x={c.x - 9}
                  y={c.y - 9}
                  width="18"
                  height="18"
                  rx="5"
                  fill={isDest ? "#0ea5e9" : "#1e293b"}
                  stroke={isDest ? "#e0f2fe" : "#38bdf8"}
                  strokeWidth="2"
                />
                <text
                  x={c.x}
                  y={c.y + 23}
                  textAnchor="middle"
                  fill={isDest ? "#7dd3fc" : "#94a3b8"}
                  fontSize={isDest ? "10.5" : "9"}
                  fontWeight={isDest ? "700" : "500"}
                >
                  {c.label}
                </text>
              </g>
            );
          })}

          {/* Live Moving Courier Marker for Active Order */}
          {activeOrder && activeOrder.fulfillmentMode === "student_delivery" && (
            <g transform={`translate(${runnerX}, ${runnerY})`}>
              <circle r="13" fill="#f59e0b" opacity="0.28">
                <animate attributeName="r" values="10;18;10" dur="1.6s" repeatCount="indefinite" />
              </circle>
              <circle r="9" fill="#f59e0b" stroke="#0f172a" strokeWidth="2" />
              <text y="3.5" textAnchor="middle" fill="#0f172a" fontSize="9" fontWeight="800">
                R
              </text>
              <rect x="-44" y="-31" width="88" height="17" rx="6" fill="#0f172a" stroke="#f59e0b" strokeWidth="1" />
              <text y="-19" textAnchor="middle" fill="#fcd34d" fontSize="9" fontWeight="700">
                {activeOrder.courierName ? activeOrder.courierName.split(" ")[0] : "Runner"} ·{" "}
                {etaMin > 0 ? `${etaMin}m` : "Done"}
              </text>
            </g>
          )}

          {/* Idle Online/Offline Courier Dots */}
          {couriers.map((c) => {
            if (activeOrder?.courierName === c.name && activeOrder.fulfillmentMode === "student_delivery") {
              return null;
            }
            const spot = COURIER_IDLE_SPOTS[c.id] ?? { x: 300, y: 150 };
            return (
              <g key={c.id} transform={`translate(${spot.x}, ${spot.y})`}>
                <circle
                  r="6.5"
                  fill={c.isOnline ? "#10b981" : "#475569"}
                  stroke="#0f172a"
                  strokeWidth="1.5"
                />
                <text y="16" textAnchor="middle" fill={c.isOnline ? "#6ee7b7" : "#64748b"} fontSize="8.5">
                  {c.name.split(" ")[0]} ({c.transportMode})
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* Active Route & 4-Step Progress Bar */}
      {activeOrder && (
        <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/70 p-3.5 text-xs">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 text-slate-200">
              <MapPin className="h-3.5 w-3.5 text-emerald-400" />
              <span className="text-slate-400">{t.activeRoute}</span>
              <strong className="text-white">{activeOrder.restaurantName}</strong>
              <span className="text-emerald-400">→</span>
              <strong className="text-sky-300">{activeOrder.studentDorm}</strong>
              <span className="font-mono text-slate-500">({activeOrder.orderCode})</span>
            </div>
            <div className="inline-flex items-center gap-1 rounded-full bg-slate-800 px-2.5 py-0.5 font-semibold text-amber-300">
              <Clock className="h-3 w-3" />
              {t.etaPrefix} {etaMin} {t.minLabel}
            </div>
          </div>

          {activeOrder.fulfillmentMode === "self_pickup" ? (
            <p className="text-[11px] text-emerald-300">{t.selfPickupNote}</p>
          ) : (
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {steps.map((label, idx) => {
                const done = idx <= stepIndex;
                return (
                  <div
                    key={label}
                    className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-medium ${
                      done
                        ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                        : "border-slate-800 bg-slate-900/60 text-slate-500"
                    }`}
                  >
                    <CheckCircle2 className={`h-3.5 w-3.5 ${done ? "text-emerald-400" : "text-slate-600"}`} />
                    <span>{label}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Live Couriers Roster */}
      <div className="mt-3 grid gap-2.5 sm:grid-cols-2">
        {couriers.length === 0 ? (
          <p className="text-xs text-slate-400">{t.noCouriersOnline}</p>
        ) : (
          couriers.map((c) => (
            <div
              key={c.id}
              className={`flex items-center justify-between gap-3 rounded-xl border p-3 text-xs ${
                c.isOnline
                  ? "border-emerald-500/30 bg-emerald-500/5"
                  : "border-slate-800 bg-slate-950/60"
              }`}
            >
              <div className="flex items-center gap-2.5">
                <div
                  className={`flex h-8 w-8 items-center justify-center rounded-lg ${
                    c.isOnline ? "bg-emerald-500/20 text-emerald-300" : "bg-slate-800 text-slate-400"
                  }`}
                >
                  {c.transportMode === "bike" ? (
                    <Bike className="h-4 w-4" />
                  ) : (
                    <Footprints className="h-4 w-4" />
                  )}
                </div>
                <div>
                  <div className="font-semibold text-white">{c.name}</div>
                  <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                    <span>
                      {c.transportMode === "bike" ? t.bikeMode : t.walkMode} · {c.dormName}
                    </span>
                    <span className="inline-flex items-center gap-0.5 text-amber-300">
                      <Star className="h-3 w-3 fill-amber-300" /> {c.ratingAvg.toFixed(2)}
                    </span>
                    <span>
                      {c.completedDeliveries} {t.deliveriesLabel}
                    </span>
                  </div>
                </div>
              </div>
              <span
                className={`rounded-full px-2.5 py-0.5 text-[10px] font-semibold ${
                  c.isOnline
                    ? "bg-emerald-500/20 text-emerald-300"
                    : "bg-slate-800 text-slate-400"
                }`}
              >
                {c.isOnline ? t.online : t.offline}
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}