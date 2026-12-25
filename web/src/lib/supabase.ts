import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { FoodBatch, Restaurant, StorageType } from "./types";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const SUPABASE_PUBLISHABLE_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "";

let cachedClient: SupabaseClient | null = null;

export function isSupabaseConfigured(): boolean {
  return Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);
}

export function getSupabaseBrowser(): SupabaseClient | null {
  if (!isSupabaseConfigured()) return null;
  if (!cachedClient) {
    cachedClient = createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        lock: async <R,>(
          _name: string,
          _acquireTimeout: number,
          fn: () => Promise<R>
        ): Promise<R> => await fn(),
      },
    });
  }
  return cachedClient;
}

interface RawRestaurantRow {
  id: string;
  name: string;
  category: string;
  campus_zone: string;
  distance_km: number | string;
  freshness_score: number | string;
  red_strikes: number;
  verified_fresh: boolean;
  commission_rate: number | string;
  total_recovered_usd: number | string;
}

interface RawBatchRow {
  id: string;
  restaurant_id: string;
  title: string;
  storage_type: StorageType;
  dietary_tags?: string[] | null;
  allergens: string[] | null;
  cooked_at: string;
  expires_at: string;
  pickup_window_end: string;
  original_price_usd: number | string;
  min_price_usd: number | string;
  initial_qty: number;
  remaining_qty: number;
  source_channel: string;
  status: string;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export interface LiveCatalogResult {
  connected: boolean;
  restaurants?: Restaurant[];
  batches?: FoodBatch[];
}

export async function fetchLiveCatalog(): Promise<LiveCatalogResult> {
  const client = getSupabaseBrowser();
  if (!client) return { connected: false };

  const [restRes, batchRes] = await Promise.all([
    client
      .from("restaurants")
      .select(
        "id, name, category, campus_zone, distance_km, freshness_score, red_strikes, verified_fresh, commission_rate, total_recovered_usd"
      )
      .order("freshness_score", { ascending: false }),
    client
      .from("food_batches")
      .select("*")
      .in("status", ["active", "sold_out"])
      .order("created_at", { ascending: false }),
  ]);

  if (restRes.error || batchRes.error || !restRes.data || !batchRes.data) {
    return { connected: false };
  }

  const restaurants: Restaurant[] = (restRes.data as RawRestaurantRow[]).map((r) => {
    const dist = Number(r.distance_km ?? 0.4);
    return {
      id: r.id,
      name: r.name,
      category: r.category,
      campusZone: r.campus_zone,
      distanceKm: dist,
      walkMinutes: Math.max(2, Math.round(dist * 13)),
      freshnessScore: Number(r.freshness_score ?? 98),
      redStrikes: r.red_strikes ?? 0,
      verifiedFresh: Boolean(r.verified_fresh),
      commissionRate: Number(r.commission_rate ?? 0.12),
      totalRecoveredUsd: Number(r.total_recovered_usd ?? 0),
    };
  });

  const restMap = new Map(restaurants.map((r) => [r.id, r]));

  const batches: FoodBatch[] = (batchRes.data as RawBatchRow[]).map((b) => {
    const rest = restMap.get(b.restaurant_id);
    const msLeft = new Date(b.pickup_window_end).getTime() - Date.now();
    const minutesLeft = Math.max(0, Math.round(msLeft / 60_000));
    return {
      id: b.id,
      restaurantId: b.restaurant_id,
      restaurantName: rest?.name ?? "Campus Partner",
      title: b.title,
      storageType: b.storage_type ?? "hot",
      dietaryTags: b.dietary_tags?.length
        ? b.dietary_tags
        : (b.allergens ?? []).includes("halal")
        ? ["halal"]
        : [],
      allergens: (b.allergens ?? []).filter((a) => a.toLowerCase() !== "halal"),
      cookedAt: formatClock(b.cooked_at),
      expiresAt: formatClock(b.expires_at),
      minutesLeft,
      totalWindowMinutes: Math.max(120, minutesLeft + 30),
      originalPrice: Number(b.original_price_usd),
      minPrice: Number(b.min_price_usd),
      initialQty: b.initial_qty,
      remainingQty: b.remaining_qty,
      distanceKm: rest?.distanceKm ?? 0.4,
      walkMinutes: rest?.walkMinutes ?? 5,
      freshnessScore: rest?.freshnessScore ?? 98,
      verifiedFresh: rest?.verifiedFresh ?? true,
      sourceChannel: b.source_channel === "merchant_web" ? "merchant_web" : "voice_ai",
      status:
        b.status === "sold_out"
          ? "sold_out"
          : b.status === "expired"
          ? "expired"
          : b.status === "paused_safety"
          ? "paused_safety"
          : "active",
    };
  });

  return { connected: true, restaurants, batches };
}

export function subscribeToLiveBatches(onChange: () => void): () => void {
  const client = getSupabaseBrowser();
  if (!client) return () => {};

  const channel = client
    .channel("student-food-ai-live-batches")
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table: "food_batches" },
      () => {
        onChange();
      }
    )
    .subscribe();

  return () => {
    void client.removeChannel(channel);
  };
}
