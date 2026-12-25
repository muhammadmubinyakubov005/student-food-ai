"use client";

import { useEffect, useRef, useState } from "react";
import type * as LeafletNS from "leaflet";
import {
  Bike,
  CheckCircle2,
  Clock,
  Crosshair,
  Footprints,
  LocateFixed,
  MapPin,
  Navigation,
  Star,
} from "lucide-react";
import { I18N, Lang } from "@/lib/i18n";
import { CourierProfile, OrderItem } from "@/lib/types";

interface CampusLiveMapProps {
  lang: Lang;
  couriers: CourierProfile[];
  orders: OrderItem[];
}

interface GeoPoint {
  lat: number;
  lng: number;
  label: string;
}

type TileStyle = "dark" | "street";

const TASHKENT_CENTER: [number, number] = [41.3106, 69.2528];

const RESTAURANT_COORDS: Record<string, GeoPoint> = {
  "Central Choyxona": { lat: 41.3126, lng: 69.2478, label: "Central Choyxona" },
  "Campus Bakery & Pastry": { lat: 41.3145, lng: 69.2544, label: "Campus Bakery & Pastry" },
  "Dorm Cafe Express": { lat: 41.3078, lng: 69.2535, label: "Dorm Cafe Express" },
  "Tashkent Osh Markazi": { lat: 41.3092, lng: 69.2442, label: "Tashkent Osh Markazi" },
};

const DORM_COORDS: Record<string, GeoPoint> = {
  "Dorm #1": { lat: 41.3142, lng: 69.2588, label: "Dorm #1" },
  "Dorm #2": { lat: 41.3106, lng: 69.2596, label: "Dorm #2" },
  "Dorm #3": { lat: 41.3069, lng: 69.2562, label: "Dorm #3" },
};

const COURIER_IDLE_COORDS: Record<string, [number, number]> = {
  "cour-1": [41.3119, 69.2498],
  "cour-2": [41.3088, 69.2548],
};

function resolveDorm(dormText: string): GeoPoint {
  if (dormText.includes("Dorm #1")) return DORM_COORDS["Dorm #1"];
  if (dormText.includes("Dorm #2")) return DORM_COORDS["Dorm #2"];
  return DORM_COORDS["Dorm #3"];
}

function resolveRestaurant(name: string): GeoPoint {
  return RESTAURANT_COORDS[name] ?? RESTAURANT_COORDS["Central Choyxona"];
}

function haversineMeters(a: [number, number], b: [number, number]): number {
  const R = 6371000;
  const dLat = ((b[0] - a[0]) * Math.PI) / 180;
  const dLng = ((b[1] - a[1]) * Math.PI) / 180;
  const s1 = Math.sin(dLat / 2);
  const s2 = Math.sin(dLng / 2);
  const aa =
    s1 * s1 +
    Math.cos((a[0] * Math.PI) / 180) * Math.cos((b[0] * Math.PI) / 180) * s2 * s2;
  return 2 * R * Math.atan2(Math.sqrt(aa), Math.sqrt(1 - aa));
}

function interpolatePolyline(coords: [number, number][], ratio: number): [number, number] {
  if (coords.length === 0) return TASHKENT_CENTER;
  if (coords.length === 1 || ratio <= 0) return coords[0];
  if (ratio >= 1) return coords[coords.length - 1];

  const segLengths: number[] = [];
  let total = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    const len = haversineMeters(coords[i], coords[i + 1]);
    segLengths.push(len);
    total += len;
  }
  if (total === 0) return coords[0];

  const target = total * ratio;
  let acc = 0;
  for (let i = 0; i < segLengths.length; i++) {
    const nextAcc = acc + segLengths[i];
    if (target <= nextAcc) {
      const localT = segLengths[i] === 0 ? 0 : (target - acc) / segLengths[i];
      return [
        coords[i][0] + (coords[i + 1][0] - coords[i][0]) * localT,
        coords[i][1] + (coords[i + 1][1] - coords[i][1]) * localT,
      ];
    }
    acc = nextAcc;
  }
  return coords[coords.length - 1];
}

function fallbackRoute(start: GeoPoint, end: GeoPoint): [number, number][] {
  const mid1: [number, number] = [start.lat, (start.lng + end.lng) / 2];
  const mid2: [number, number] = [end.lat, (start.lng + end.lng) / 2];
  return [[start.lat, start.lng], mid1, mid2, [end.lat, end.lng]];
}

const TILE_URLS: Record<TileStyle, { url: string; attribution: string }> = {
  dark: {
    url: "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; CARTO',
  },
  street: {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
  },
};

export function CampusLiveMap({ lang, couriers, orders }: CampusLiveMapProps) {
  const t = I18N[lang].map;
  const mapHostRef = useRef<HTMLDivElement | null>(null);
  const leafletRef = useRef<typeof LeafletNS | null>(null);
  const mapRef = useRef<LeafletNS.Map | null>(null);
  const tileLayerRef = useRef<LeafletNS.TileLayer | null>(null);
  const overlayGroupRef = useRef<LeafletNS.LayerGroup | null>(null);
  const runnerMarkerRef = useRef<LeafletNS.Marker | null>(null);
  const userMarkerRef = useRef<LeafletNS.CircleMarker | null>(null);
  const routeCoordsRef = useRef<[number, number][]>([]);
  const routeTotalMetersRef = useRef<number>(950);

  const [mapReady, setMapReady] = useState(false);
  const [tileStyle, setTileStyle] = useState<TileStyle>("dark");
  const [selectedOrderId, setSelectedOrderId] = useState<string>(orders[0]?.id ?? "");
  const [routeDistanceM, setRouteDistanceM] = useState<number>(950);
  const [remainingDistanceM, setRemainingDistanceM] = useState<number>(620);
  const [etaMin, setEtaMin] = useState<number>(7);
  const [gpsStatus, setGpsStatus] = useState<string | null>(null);
  const [animProgress, setAnimProgress] = useState<number>(0.18);

  useEffect(() => {
    if (orders.length > 0 && !orders.some((o) => o.id === selectedOrderId)) {
      setSelectedOrderId(orders[0].id);
    }
  }, [orders, selectedOrderId]);

  const activeOrder = orders.find((o) => o.id === selectedOrderId) ?? orders[0] ?? null;
  const onlineCount = couriers.filter((c) => c.isOnline).length;

  let stepIndex = 0;
  if (activeOrder) {
    if (activeOrder.status === "reserved" || activeOrder.status === "batched_for_courier") {
      stepIndex = 0;
    } else if (activeOrder.status === "courier_assigned") {
      stepIndex = 1;
    } else if (activeOrder.status === "picked_up") {
      stepIndex = 2;
    } else if (activeOrder.status === "delivered") {
      stepIndex = 3;
    } else {
      stepIndex = 2;
    }
  }

  // 1. Initialize Leaflet Map once on client
  useEffect(() => {
    let cancelled = false;
    const container = mapHostRef.current;
    if (!container || mapRef.current) return;

    void import("leaflet").then((mod) => {
      if (cancelled || !mapHostRef.current) return;
      const L = (mod.default ?? mod) as typeof LeafletNS;
      leafletRef.current = L;

      const el = mapHostRef.current as HTMLDivElement & { _leaflet_id?: number };
      if (el._leaflet_id) {
        delete el._leaflet_id;
      }

      const map = L.map(el, {
        center: TASHKENT_CENTER,
        zoom: 15,
        zoomControl: true,
        scrollWheelZoom: true,
      });

      const cfg = TILE_URLS.dark;
      const tiles = L.tileLayer(cfg.url, {
        maxZoom: 19,
        attribution: cfg.attribution,
      }).addTo(map);

      const overlays = L.layerGroup().addTo(map);

      mapRef.current = map;
      tileLayerRef.current = tiles;
      overlayGroupRef.current = overlays;
      setMapReady(true);

      setTimeout(() => {
        if (!cancelled) map.invalidateSize();
      }, 250);
    });

    return () => {
      cancelled = true;
      if (mapRef.current) {
        mapRef.current.remove();
        mapRef.current = null;
        tileLayerRef.current = null;
        overlayGroupRef.current = null;
        runnerMarkerRef.current = null;
        userMarkerRef.current = null;
        setMapReady(false);
      }
    };
  }, []);

  // 2. Switch Dark / Street tile style
  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    if (!mapReady || !L || !map) return;

    if (tileLayerRef.current) {
      map.removeLayer(tileLayerRef.current);
    }
    const cfg = TILE_URLS[tileStyle];
    tileLayerRef.current = L.tileLayer(cfg.url, {
      maxZoom: 19,
      attribution: cfg.attribution,
    }).addTo(map);
  }, [tileStyle, mapReady]);

  // 3. Draw restaurant pins, dorm pins, idle couriers & fetch real OSRM street route
  useEffect(() => {
    const L = leafletRef.current;
    const map = mapRef.current;
    const group = overlayGroupRef.current;
    if (!mapReady || !L || !map || !group) return;

    let cancelled = false;
    group.clearLayers();
    runnerMarkerRef.current = null;

    const restCoord = activeOrder
      ? resolveRestaurant(activeOrder.restaurantName)
      : RESTAURANT_COORDS["Central Choyxona"];
    const dormCoord = activeOrder ? resolveDorm(activeOrder.studentDorm) : DORM_COORDS["Dorm #3"];

    // Restaurant Markers
    Object.entries(RESTAURANT_COORDS).forEach(([name, pt]) => {
      const isTarget = activeOrder?.restaurantName === name;
      const icon = L.divIcon({
        className: "",
        html: `<div style="display:flex;align-items:center;gap:4px;transform:translate(-50%,-50%);white-space:nowrap;">
          <span style="display:inline-flex;width:${isTarget ? 18 : 13}px;height:${isTarget ? 18 : 13}px;border-radius:9999px;background:${isTarget ? "#10b981" : "#1e293b"};border:2px solid #ecfdf5;box-shadow:0 0 12px rgba(16,185,129,${isTarget ? "0.7" : "0.2"});"></span>
          <span style="background:rgba(2,6,23,0.88);color:${isTarget ? "#6ee7b7" : "#cbd5e1"};border:1px solid ${isTarget ? "#10b981" : "#334155"};padding:1px 6px;border-radius:6px;font-size:10px;font-weight:${isTarget ? 700 : 500};">${pt.label}</span>
        </div>`,
        iconSize: [0, 0],
      });
      L.marker([pt.lat, pt.lng], { icon })
        .bindPopup(`<strong>${pt.label}</strong><br/>Partner Kitchen · Tashkent`)
        .addTo(group);
    });

    // Dorm Markers
    Object.entries(DORM_COORDS).forEach(([name, pt]) => {
      const isDest = Boolean(activeOrder && activeOrder.studentDorm.includes(name));
      const icon = L.divIcon({
        className: "",
        html: `<div style="display:flex;align-items:center;gap:4px;transform:translate(-50%,-50%);white-space:nowrap;">
          <span style="display:inline-flex;width:${isDest ? 17 : 13}px;height:${isDest ? 17 : 13}px;border-radius:4px;background:${isDest ? "#0ea5e9" : "#1e293b"};border:2px solid #e0f2fe;box-shadow:0 0 12px rgba(14,165,233,${isDest ? "0.7" : "0.2"});"></span>
          <span style="background:rgba(2,6,23,0.88);color:${isDest ? "#7dd3fc" : "#cbd5e1"};border:1px solid ${isDest ? "#0ea5e9" : "#334155"};padding:1px 6px;border-radius:6px;font-size:10px;font-weight:${isDest ? 700 : 500};">${pt.label}</span>
        </div>`,
        iconSize: [0, 0],
      });
      L.marker([pt.lat, pt.lng], { icon })
        .bindPopup(`<strong>${pt.label}</strong><br/>Student Residence`)
        .addTo(group);
    });

    // Idle Couriers
    couriers.forEach((c) => {
      if (
        activeOrder &&
        activeOrder.fulfillmentMode === "student_delivery" &&
        activeOrder.courierName === c.name
      ) {
        return;
      }
      const spot = COURIER_IDLE_COORDS[c.id] ?? [41.3112, 69.2512];
      const dotColor = c.isOnline ? "#10b981" : "#64748b";
      const icon = L.divIcon({
        className: "",
        html: `<div style="transform:translate(-50%,-50%);white-space:nowrap;display:flex;align-items:center;gap:4px;">
          <span style="display:inline-block;width:11px;height:11px;border-radius:9999px;background:${dotColor};border:2px solid #0f172a;"></span>
          <span style="background:rgba(15,23,42,0.88);color:${c.isOnline ? "#6ee7b7" : "#94a3b8"};padding:1px 5px;border-radius:5px;font-size:9px;">${c.name.split(" ")[0]} (${c.transportMode})</span>
        </div>`,
        iconSize: [0, 0],
      });
      L.marker(spot, { icon })
        .bindPopup(
          `<strong>${c.name}</strong><br/>${c.isOnline ? "ONLINE" : "OFFLINE"} · ${c.transportMode} · ${c.ratingAvg.toFixed(2)}★`
        )
        .addTo(group);
    });

    const drawRoute = (coords: [number, number][], distanceMeters: number) => {
      if (cancelled) return;
      routeCoordsRef.current = coords;
      routeTotalMetersRef.current = Math.max(120, Math.round(distanceMeters));
      setRouteDistanceM(routeTotalMetersRef.current);

      L.polyline(coords, {
        color: "#10b981",
        weight: 6,
        opacity: 0.25,
        lineJoin: "round",
      }).addTo(group);

      const activeLine = L.polyline(coords, {
        color: "#34d399",
        weight: 3.5,
        dashArray: "8, 8",
        opacity: 0.95,
        lineJoin: "round",
      }).addTo(group);

      if (activeOrder && activeOrder.fulfillmentMode === "student_delivery") {
        const startPos = coords[0];
        const runnerName = activeOrder.courierName
          ? activeOrder.courierName.split(" ")[0]
          : "Runner";
        const runnerIcon = L.divIcon({
          className: "",
          html: `<div style="position:relative;transform:translate(-50%,-50%);display:flex;align-items:center;justify-content:center;">
            <span class="courier-pulse-ring"></span>
            <span style="position:relative;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:9999px;background:#f59e0b;color:#0f172a;font-size:11px;font-weight:800;border:2px solid #0f172a;box-shadow:0 4px 12px rgba(245,158,11,0.55);">R</span>
            <span style="position:absolute;top:-22px;left:50%;transform:translateX(-50%);background:#0f172a;color:#fcd34d;border:1px solid #f59e0b;padding:1px 6px;border-radius:6px;font-size:9px;font-weight:700;white-space:nowrap;">${runnerName}</span>
          </div>`,
          iconSize: [0, 0],
        });
        runnerMarkerRef.current = L.marker(startPos, {
          icon: runnerIcon,
          zIndexOffset: 1000,
        })
          .bindPopup(
            `<strong>${activeOrder.courierName ?? "Campus Runner"}</strong><br/>Order ${activeOrder.orderCode} → ${activeOrder.studentDorm}`
          )
          .addTo(group);
      }

      map.fitBounds(activeLine.getBounds(), { padding: [46, 46], maxZoom: 16 });
    };

    const loadOsrmRoute = async () => {
      try {
        const url = `https://router.project-osrm.org/route/v1/foot/${restCoord.lng},${restCoord.lat};${dormCoord.lng},${dormCoord.lat}?overview=full&geometries=geojson`;
        const resp = await fetch(url);
        if (!resp.ok) throw new Error("OSRM unavailable");
        const data = (await resp.json()) as {
          routes?: Array<{
            distance?: number;
            geometry?: { coordinates?: [number, number][] };
          }>;
        };
        const rawCoords = data.routes?.[0]?.geometry?.coordinates;
        if (rawCoords && rawCoords.length > 1) {
          const latLngs: [number, number][] = rawCoords.map(([lng, lat]) => [lat, lng]);
          drawRoute(latLngs, data.routes?.[0]?.distance ?? 950);
          return;
        }
        throw new Error("Empty OSRM route");
      } catch {
        const fb = fallbackRoute(restCoord, dormCoord);
        let d = 0;
        for (let i = 0; i < fb.length - 1; i++) d += haversineMeters(fb[i], fb[i + 1]);
        drawRoute(fb, d);
      }
    };

    void loadOsrmRoute();

    return () => {
      cancelled = true;
    };
  }, [mapReady, activeOrder?.id, activeOrder?.restaurantName, activeOrder?.studentDorm, activeOrder?.courierName, activeOrder?.fulfillmentMode, couriers]);

  // 4. Live Courier GPS Animation along the real street polyline
  useEffect(() => {
    if (!activeOrder) return;

    if (activeOrder.status === "delivered") {
      setAnimProgress(1);
      return;
    }
    if (activeOrder.status === "reserved" || activeOrder.status === "batched_for_courier") {
      setAnimProgress(0.02);
      return;
    }

    const baseStart = activeOrder.status === "picked_up" ? 0.42 : 0.1;
    const maxCap = activeOrder.status === "picked_up" ? 0.94 : 0.34;
    setAnimProgress(baseStart);

    const interval = setInterval(() => {
      setAnimProgress((prev) => {
        const next = prev + 0.015;
        return next > maxCap ? baseStart : next;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [activeOrder?.id, activeOrder?.status]);

  useEffect(() => {
    const marker = runnerMarkerRef.current;
    const coords = routeCoordsRef.current;
    if (coords.length > 1) {
      const pos = interpolatePolyline(coords, animProgress);
      if (marker) {
        marker.setLatLng(pos);
      }
      const rem = Math.max(0, Math.round(routeTotalMetersRef.current * (1 - animProgress)));
      setRemainingDistanceM(rem);
      setEtaMin(rem === 0 ? 0 : Math.max(1, Math.ceil(rem / 78)));
    }
  }, [animProgress, routeDistanceM]);

  const handleLocateMe = () => {
    if (!("geolocation" in navigator)) {
      setGpsStatus(t.gpsDenied);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const L = leafletRef.current;
        const map = mapRef.current;
        if (!L || !map) return;
        const latLng: [number, number] = [pos.coords.latitude, pos.coords.longitude];
        if (userMarkerRef.current) {
          userMarkerRef.current.setLatLng(latLng);
        } else {
          userMarkerRef.current = L.circleMarker(latLng, {
            radius: 8,
            color: "#ffffff",
            weight: 2,
            fillColor: "#38bdf8",
            fillOpacity: 0.95,
          })
            .bindPopup("<strong>You (Live GPS)</strong>")
            .addTo(map);
        }
        map.setView(latLng, 16, { animate: true });
        setGpsStatus(t.gpsLocated);
      },
      () => {
        setGpsStatus(t.gpsDenied);
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  const handleCenterCampus = () => {
    const map = mapRef.current;
    if (!map) return;
    map.setView(TASHKENT_CENTER, 15, { animate: true });
    setGpsStatus(null);
  };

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
            <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300">
              {t.liveMoving}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-slate-400">
            {t.subtitle} · <span className="text-emerald-300">{t.realRoadRoute}</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <button
            type="button"
            onClick={() => setTileStyle((s) => (s === "dark" ? "street" : "dark"))}
            className="rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          >
            {tileStyle === "dark" ? t.streetStyle : t.darkStyle}
          </button>
          <button
            type="button"
            onClick={handleLocateMe}
            className="inline-flex items-center gap-1 rounded-lg border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-[11px] font-semibold text-sky-300 hover:bg-sky-500/25"
          >
            <LocateFixed className="h-3.5 w-3.5" /> {t.myLocation}
          </button>
          <button
            type="button"
            onClick={handleCenterCampus}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700"
          >
            <Crosshair className="h-3.5 w-3.5" /> {t.centerCampus}
          </button>
        </div>
      </div>

      {orders.length > 1 && (
        <div className="mb-2.5 flex flex-wrap items-center gap-1.5 text-xs">
          <span className="text-slate-400">{t.selectOrder}</span>
          {orders.slice(0, 5).map((o) => (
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

      {gpsStatus && (
        <div className="mb-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-[11px] text-sky-300">
          {gpsStatus}
        </div>
      )}

      {/* Real Interactive OpenStreetMap / Leaflet Map */}
      <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950">
        <div ref={mapHostRef} className="h-80 w-full sm:h-96" />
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
            <div className="inline-flex items-center gap-2">
              <span className="rounded-full bg-slate-800 px-2.5 py-0.5 font-mono text-[11px] text-sky-300">
                {remainingDistanceM}
                {t.distanceUnit} / {routeDistanceM}
                {t.distanceUnit}
              </span>
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-800 px-2.5 py-0.5 font-semibold text-amber-300">
                <Clock className="h-3 w-3" />
                {t.etaPrefix} {etaMin} {t.minLabel}
              </span>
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
                    <CheckCircle2
                      className={`h-3.5 w-3.5 ${done ? "text-emerald-400" : "text-slate-600"}`}
                    />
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
                    c.isOnline
                      ? "bg-emerald-500/20 text-emerald-300"
                      : "bg-slate-800 text-slate-400"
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