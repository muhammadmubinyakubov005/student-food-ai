import { FoodBatch, ImpactMetrics, OrderItem, StorageType, VoiceRole } from "./types";

const VOICE_SERVER_URL = (
  process.env.NEXT_PUBLIC_VOICE_SERVER_URL ?? "http://localhost:8080"
).replace(/\/$/, "");

export interface RawRemoteBatch {
  id: string;
  restaurantId: string;
  restaurantName?: string;
  title: string;
  storageType: StorageType;
  allergens: string[];
  cookedAt: string;
  expiresAt: string;
  minutesLeft?: number;
  totalWindowMinutes: number;
  originalPrice: number;
  minPrice: number;
  initialQty: number;
  remainingQty: number;
  distanceKm?: number;
  walkMinutes?: number;
  freshnessScore?: number;
  verifiedFresh?: boolean;
  sourceChannel: "voice_ai" | "merchant_web";
  status: "active" | "sold_out" | "expired" | "paused_safety";
}

export interface RawRemoteOrder {
  id: string;
  orderCode: string;
  batchId: string;
  batchTitle: string;
  restaurantName: string;
  studentName: string;
  studentDorm: string;
  quantity: number;
  fulfillmentMode: "self_pickup" | "student_delivery";
  bringOwnContainer: boolean;
  unitPriceUsd: number;
  ecoDiscountUsd: number;
  deliveryFeeUsd: number;
  totalPaidUsd: number;
  pickupQrCode: string;
  deliveryPin: string;
  courierName: string | null;
  status: OrderItem["status"];
  escrowStatus: OrderItem["escrowStatus"];
  pinIssueFlagged: boolean;
}

export interface RemoteSnapshot {
  batches?: RawRemoteBatch[];
  orders?: RawRemoteOrder[];
  impact?: ImpactMetrics;
}

export interface SimulateVoiceResponse {
  replyText: string;
  toolUsed?: string;
  usedFallback?: boolean;
  state?: RemoteSnapshot;
}

export interface OutboundCallResponse {
  ok: boolean;
  simulated?: boolean;
  callSid?: string;
  error?: string;
}

function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
}

export function mapRemoteBatches(raw: RawRemoteBatch[]): FoodBatch[] {
  return raw.map((b) => ({
    id: b.id,
    restaurantId: b.restaurantId,
    restaurantName: b.restaurantName ?? "Campus Partner",
    title: b.title,
    storageType: b.storageType ?? "hot",
    allergens: b.allergens?.length ? b.allergens : ["halal"],
    cookedAt: formatClock(b.cookedAt),
    expiresAt: formatClock(b.expiresAt),
    minutesLeft: Math.max(0, b.minutesLeft ?? 60),
    totalWindowMinutes: Math.max(60, b.totalWindowMinutes ?? 120),
    originalPrice: Number(b.originalPrice),
    minPrice: Number(b.minPrice),
    initialQty: b.initialQty,
    remainingQty: b.remainingQty,
    distanceKm: b.distanceKm ?? 0.35,
    walkMinutes: b.walkMinutes ?? 5,
    freshnessScore: b.freshnessScore ?? 98.5,
    verifiedFresh: b.verifiedFresh ?? true,
    sourceChannel: b.sourceChannel ?? "voice_ai",
    status: b.status ?? "active",
  }));
}

export function mapRemoteOrders(raw: RawRemoteOrder[]): OrderItem[] {
  return raw.map((o) => ({
    id: o.id,
    orderCode: o.orderCode,
    batchId: o.batchId,
    batchTitle: o.batchTitle,
    restaurantName: o.restaurantName,
    studentName: o.studentName,
    studentDorm: o.studentDorm,
    quantity: o.quantity,
    fulfillmentMode: o.fulfillmentMode,
    bringOwnContainer: o.bringOwnContainer,
    unitPriceUsd: Number(o.unitPriceUsd),
    ecoDiscountUsd: Number(o.ecoDiscountUsd),
    deliveryFeeUsd: Number(o.deliveryFeeUsd),
    totalPaidUsd: Number(o.totalPaidUsd),
    pickupQrCode: o.pickupQrCode,
    deliveryPin: o.deliveryPin,
    courierName: o.courierName,
    status: o.status,
    escrowStatus: o.escrowStatus,
    pinIssueFlagged: Boolean(o.pinIssueFlagged),
  }));
}

export function getDashboardWsUrl(): string {
  return `${VOICE_SERVER_URL.replace(/^http/, "ws")}/ws/dashboard`;
}

export async function simulateVoiceTurn(
  role: VoiceRole,
  prompt: string
): Promise<SimulateVoiceResponse | null> {
  try {
    const resp = await fetch(`${VOICE_SERVER_URL}/api/voice/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, prompt }),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as SimulateVoiceResponse;
  } catch {
    return null;
  }
}

export async function triggerOutboundCall(
  to: string,
  role: VoiceRole
): Promise<OutboundCallResponse> {
  try {
    const resp = await fetch(`${VOICE_SERVER_URL}/twilio/outbound`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ to, role, mode: "gather" }),
    });
    const data = (await resp.json()) as {
      simulated?: boolean;
      callSid?: string;
      error?: string;
    };
    if (!resp.ok) {
      return { ok: false, error: data.error ?? `HTTP ${resp.status}` };
    }
    return { ok: true, simulated: data.simulated, callSid: data.callSid };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error calling voice server",
    };
  }
}
