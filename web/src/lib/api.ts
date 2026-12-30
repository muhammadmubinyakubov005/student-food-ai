import {
  AuditLogItem,
  CourierProfile,
  DisputeCase,
  FoodBatch,
  ImpactMetrics,
  ManualCardInfoResponse,
  OrderItem,
  PaymentItem,
  Restaurant,
  StorageType,
  StudentApplication,
  VoiceLogItem,
  VoiceRole,
  WeeklyPayoutSummary,
} from "./types";

import { getSupabaseBrowser } from "./supabase";
import {
  buildDashboardWsUrl,
  DashboardWsTicketResponse,
  parseJsonApiResponse,
} from "./dashboardWsClient";

export type { DashboardWsTicketResponse };

const VOICE_SERVER_URL = (
  process.env.NEXT_PUBLIC_VOICE_SERVER_URL ?? "http://localhost:8080"
).replace(/\/$/, "");

export function setApiRoleContext(_role: string | null): void {
  // Deprecated no-op: role is always resolved server-side from Bearer JWT + public.users.role
}

function makeIdempotencyKey(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface RawRemoteBatch {
  id: string;
  restaurantId: string;
  restaurantName?: string;
  title: string;
  storageType: StorageType;
  dietaryTags?: string[];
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
  paymentMethod?: OrderItem["paymentMethod"];
  paymentRef?: string | null;
  paymentDeadlineAt?: string | null;
  createdAt?: string;
  cancelDeadlineAt?: string;
  cancelledAt?: string | null;
}

export interface RawRemoteCourier {
  id: string;
  name: string;
  studentIdCode: string;
  dormName: string;
  isOnline: boolean;
  transportMode: "walk" | "bike";
  trustTier: number;
  maxBatchSize: number;
  completedDeliveries: number;
  ratingAvg: number;
  agreementAcceptedAt: string | null;
  rollingReserveUsd: number;
  totalEarningsUsd: number;
  suspendedUntil: string | null;
  unpaidDebtUsd: number;
}

export interface RemoteSnapshot {
  restaurants?: Restaurant[];
  studentApplications?: StudentApplication[];
  batches?: RawRemoteBatch[];
  couriers?: RawRemoteCourier[];
  orders?: RawRemoteOrder[];
  payments?: PaymentItem[];
  weeklyPayouts?: WeeklyPayoutSummary;
  disputes?: DisputeCase[];
  voiceLogs?: VoiceLogItem[];
  auditLogs?: AuditLogItem[];
  impact?: ImpactMetrics;
}

export interface ApiResult<T> {
  ok: boolean;
  status?: number;
  data?: T;
  error?: string;
}

export interface SimulateVoiceResponse {
  replyText: string;
  toolUsed?: string;
  interactionId?: string;
  usedFallback?: boolean;
  audioBase64?: string;
  audioMimeType?: string;
  ttsModel?: string;
  ttsVoice?: string;
  state?: RemoteSnapshot;
}

export interface OutboundCallResponse {
  ok: boolean;
  simulated?: boolean;
  callSid?: string;
  error?: string;
}

export interface SmsResponse {
  ok: boolean;
  simulated?: boolean;
  messageSid?: string;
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
    dietaryTags: Array.isArray(b.dietaryTags)
      ? b.dietaryTags
      : (b.allergens ?? []).includes("halal")
      ? ["halal"]
      : [],
    allergens: (b.allergens ?? []).filter((a) => a.toLowerCase() !== "halal"),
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
    paymentMethod: o.paymentMethod,
    paymentRef: o.paymentRef ?? null,
    paymentDeadlineAt: o.paymentDeadlineAt ?? null,
    createdAt: o.createdAt,
    cancelDeadlineAt: o.cancelDeadlineAt,
    cancelledAt: o.cancelledAt ?? null,
  }));
}

export function mapRemoteCourier(raw: RawRemoteCourier): CourierProfile {
  return {
    id: raw.id,
    name: raw.name,
    studentIdCode: raw.studentIdCode,
    dormName: raw.dormName,
    isOnline: Boolean(raw.isOnline),
    transportMode: raw.transportMode,
    trustTier: raw.trustTier,
    maxBatchSize: raw.maxBatchSize,
    completedDeliveries: raw.completedDeliveries,
    ratingAvg: Number(raw.ratingAvg),
    agreementAccepted: Boolean(raw.agreementAcceptedAt),
    rollingReserveUsd: Number(raw.rollingReserveUsd),
    totalEarningsUsd: Number(raw.totalEarningsUsd),
    suspendedUntil: raw.suspendedUntil,
    unpaidDebtUsd: Number(raw.unpaidDebtUsd),
  };
}

export function getVoiceServerUrl(): string {
  return VOICE_SERVER_URL;
}

export function getDashboardWsUrl(ticket: string): string {
  return buildDashboardWsUrl(VOICE_SERVER_URL, ticket);
}

export async function requestDashboardWsTicket(): Promise<
  ApiResult<DashboardWsTicketResponse>
> {
  return fetchJson<DashboardWsTicketResponse>("/api/auth/ws-ticket", {
    method: "POST",
  });
}

async function fetchJson<T>(
  path: string,
  options?: RequestInit,
  timeoutMs = 8000
): Promise<ApiResult<T>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const authHeaders: Record<string, string> = {};
    const sb = getSupabaseBrowser();
    if (sb) {
      const { data } = await sb.auth.getSession();
      const token = data.session?.access_token;
      if (token) {
        authHeaders.Authorization = `Bearer ${token}`;
      }
    }
    const resp = await fetch(`${VOICE_SERVER_URL}${path}`, {
      ...options,
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
        ...(options?.headers ?? {}),
      },
    });
    return await parseJsonApiResponse<T>(resp);
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Network error",
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface AuthMeResponse {
  authenticated: boolean;
  authUserId: string;
  userId: string | null;
  email: string;
  fullName: string;
  role: "student" | "courier" | "restaurant" | "admin";
  isActive: boolean;
}

export async function fetchAuthenticatedMe(): Promise<ApiResult<AuthMeResponse>> {
  return fetchJson<AuthMeResponse>("/api/auth/me", { method: "GET" });
}

export async function fetchRemoteState(): Promise<RemoteSnapshot | null> {
  const res = await fetchJson<RemoteSnapshot>("/api/state", { method: "GET" });
  return res.ok ? res.data ?? null : null;
}

export async function publishRemoteBatch(payload: {
  restaurantId: string;
  title: string;
  quantity: number;
  originalPrice: number;
  minPrice: number;
  minutesUntilClose: number;
  storageType: StorageType;
  dietaryTags?: string[];
  allergens: string[];
  sourceChannel: "voice_ai" | "merchant_web";
}): Promise<ApiResult<{ id: string; state?: RemoteSnapshot }>> {
  return fetchJson("/api/batches", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function createRemoteOrder(payload: {
  batchId: string;
  quantity?: number;
  studentName: string;
  studentDorm: string;
  fulfillmentMode: "self_pickup" | "student_delivery";
  bringOwnContainer: boolean;
  sourceChannel?: "web" | "voice_ai";
  paymentMethod?: "card_p2p" | "payme" | "click" | "demo_escrow";
  paymentRef?: string;
  idempotencyKey?: string;
}): Promise<ApiResult<RawRemoteOrder & { state?: RemoteSnapshot }>> {
  const idemKey = payload.idempotencyKey ?? makeIdempotencyKey("order");
  return fetchJson("/api/orders", {
    method: "POST",
    headers: { "Idempotency-Key": idemKey },
    body: JSON.stringify({ ...payload, idempotencyKey: idemKey }),
  });
}

export interface MyStudentProfileResponse {
  id: string;
  userId: string;
  fullName: string;
  email: string;
  universityName: string;
  universityEmail: string;
  studentIdCode: string;
  dormName: string;
  dormRoom: string;
  verificationMethod: string;
  status: "pending" | "verified" | "rejected";
  verificationNote: string | null;
}

export async function fetchMyStudentProfile(): Promise<
  ApiResult<{ student: MyStudentProfileResponse | null }>
> {
  return fetchJson("/api/students/me", { method: "GET" });
}

export async function submitStudentVerificationRequest(payload: {
  universityName: string;
  universityEmail?: string;
  studentIdCode: string;
  dormName?: string;
  dormRoom?: string;
}): Promise<ApiResult<{ student: MyStudentProfileResponse }>> {
  return fetchJson("/api/students/verify-request", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function acceptRemoteCourierOrder(
  orderId: string
): Promise<ApiResult<{ id: string; orderCode: string; status: string; state?: RemoteSnapshot }>> {
  return fetchJson(`/api/orders/${encodeURIComponent(orderId)}/accept`, {
    method: "POST",
  });
}

export async function cancelRemoteOrder(
  orderId: string
): Promise<ApiResult<RawRemoteOrder & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/orders/${encodeURIComponent(orderId)}/cancel`, {
    method: "POST",
  });
}

export async function confirmRemotePickup(
  orderId: string,
  qrCode: string
): Promise<ApiResult<RawRemoteOrder & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/orders/${encodeURIComponent(orderId)}/pickup`, {
    method: "POST",
    body: JSON.stringify({ qrCode }),
  });
}

export async function verifyRemoteDeliveryPin(
  orderId: string,
  pin: string
): Promise<ApiResult<RawRemoteOrder & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/orders/${encodeURIComponent(orderId)}/deliver`, {
    method: "POST",
    body: JSON.stringify({ pin }),
  });
}

export async function flagRemotePinIssue(
  orderId: string
): Promise<ApiResult<RawRemoteOrder & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/orders/${encodeURIComponent(orderId)}/pin-issue`, {
    method: "POST",
  });
}

export async function toggleRemoteCourier(
  courierId: string
): Promise<ApiResult<RawRemoteCourier & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/couriers/${encodeURIComponent(courierId)}/toggle`, {
    method: "POST",
  });
}

export async function signRemoteCourierAgreement(
  courierId: string
): Promise<ApiResult<RawRemoteCourier & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/couriers/${encodeURIComponent(courierId)}/agreement`, {
    method: "POST",
  });
}

export async function simulateRemoteCourierBreach(
  courierId: string,
  debtUsd = 4.5
): Promise<ApiResult<RawRemoteCourier & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/couriers/${encodeURIComponent(courierId)}/breach`, {
    method: "POST",
    body: JSON.stringify({ debtUsd }),
  });
}

export async function payRemoteCourierDebt(
  courierId: string
): Promise<ApiResult<RawRemoteCourier & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/couriers/${encodeURIComponent(courierId)}/pay-debt`, {
    method: "POST",
  });
}

export async function resetRemoteCourierLock(
  courierId: string
): Promise<ApiResult<RawRemoteCourier & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/couriers/${encodeURIComponent(courierId)}/reset-lock`, {
    method: "POST",
  });
}

export async function resolveRemoteDispute(
  disputeId: string,
  decision: "dismiss" | "approve_appeal" | "uphold"
): Promise<ApiResult<DisputeCase & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/disputes/${encodeURIComponent(disputeId)}/resolve`, {
    method: "POST",
    body: JSON.stringify({ decision }),
  });
}

export async function resetRemoteDemo(): Promise<ApiResult<{ ok: boolean; state?: RemoteSnapshot }>> {
  return fetchJson("/api/demo/reset", { method: "POST" });
}

export async function simulateVoiceTurn(
  role: VoiceRole,
  prompt: string,
  lang: "en" | "uz" = "en",
  currency: "UZS" | "USD" = lang === "uz" ? "UZS" : "USD",
  previousInteractionId?: string
): Promise<SimulateVoiceResponse | null> {
  const res = await fetchJson<SimulateVoiceResponse>(
    "/api/voice/simulate",
    {
      method: "POST",
      body: JSON.stringify({
        role,
        prompt,
        lang,
        currency,
        includeAudio: true,
        ...(previousInteractionId ? { previousInteractionId } : {}),
      }),
    },
    26000
  );
  return res.ok ? res.data ?? null : null;
}

export async function triggerOutboundCall(
  to: string,
  role: VoiceRole,
  lang: "en" | "uz" = "en"
): Promise<OutboundCallResponse> {
  const res = await fetchJson<{ simulated?: boolean; callSid?: string }>(
    "/twilio/outbound",
    {
      method: "POST",
      body: JSON.stringify({ to, role, lang, mode: "record" }),
    },
    12000
  );
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, simulated: res.data?.simulated, callSid: res.data?.callSid };
}

export async function sendTwilioSms(to: string, body: string): Promise<SmsResponse> {
  const res = await fetchJson<{ simulated?: boolean; messageSid?: string }>(
    "/twilio/sms",
    {
      method: "POST",
      body: JSON.stringify({ to, body }),
    },
    12000
  );
  if (!res.ok) return { ok: false, error: res.error };
  return { ok: true, simulated: res.data?.simulated, messageSid: res.data?.messageSid };
}

export async function updateRemoteRestaurantStatus(
  restaurantId: string,
  status: "verified" | "pending" | "suspended"
): Promise<ApiResult<Restaurant & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/admin/restaurants/${encodeURIComponent(restaurantId)}/status`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

export async function updateRemoteRestaurantCommission(
  restaurantId: string,
  commissionRate: number
): Promise<ApiResult<Restaurant & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/admin/restaurants/${encodeURIComponent(restaurantId)}/commission`, {
    method: "POST",
    body: JSON.stringify({ commissionRate }),
  });
}

export async function verifyRemoteStudentApplication(
  studentId: string,
  status: "verified" | "rejected"
): Promise<ApiResult<StudentApplication & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/admin/students/${encodeURIComponent(studentId)}/verify`, {
    method: "POST",
    body: JSON.stringify({ status }),
  });
}

export async function fetchManualCardInfo(): Promise<ApiResult<ManualCardInfoResponse>> {
  return fetchJson<ManualCardInfoResponse>("/api/payments/manual-card-info", {
    method: "GET",
  });
}

export async function confirmRemoteManualPayment(
  orderId: string,
  note?: string
): Promise<ApiResult<RawRemoteOrder & { idempotentReplay?: boolean; state?: RemoteSnapshot }>> {
  return fetchJson(`/api/admin/orders/${encodeURIComponent(orderId)}/payment/confirm`, {
    method: "POST",
    body: JSON.stringify(note ? { note } : {}),
  });
}

export async function rejectRemoteManualPayment(
  orderId: string,
  reason: string
): Promise<ApiResult<RawRemoteOrder & { idempotentReplay?: boolean; restoredBatches?: number; state?: RemoteSnapshot }>> {
  return fetchJson(`/api/admin/orders/${encodeURIComponent(orderId)}/payment/reject`, {
    method: "POST",
    body: JSON.stringify({ reason }),
  });
}

export async function expireRemotePendingPayments(): Promise<
  ApiResult<{ expiredCount: number; orderIds: string[] }>
> {
  return fetchJson("/api/admin/orders/payments/expire", {
    method: "POST",
    body: JSON.stringify({ limit: 50 }),
  });
}

export async function refundRemoteOrder(
  orderId: string,
  reason = "Admin refund issued"
): Promise<ApiResult<RawRemoteOrder & { state?: RemoteSnapshot }>> {
  return fetchJson(`/api/payments/${encodeURIComponent(orderId)}/refund`, {
    method: "POST",
    headers: { "Idempotency-Key": makeIdempotencyKey(`refund-${orderId}`) },
    body: JSON.stringify({ reason }),
  });
}

export async function runRemoteSundayPayout(): Promise<
  ApiResult<{ payout: unknown; state?: RemoteSnapshot }>
> {
  return fetchJson("/api/payments/payouts/run-sunday", {
    method: "POST",
    headers: { "Idempotency-Key": makeIdempotencyKey("payout") },
  });
}

export async function testPaymeWebhook(
  orderCode: string
): Promise<ApiResult<{ result?: { transaction?: string }; state?: RemoteSnapshot }>> {
  return fetchJson("/api/payments/payme/webhook", {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "PerformTransaction",
      params: {
        id: `PAYME-${Date.now().toString().slice(-6)}`,
        account: { order_code: orderCode },
      },
    }),
  });
}

export async function testClickWebhook(
  orderCode: string
): Promise<ApiResult<{ click_trans_id?: string; state?: RemoteSnapshot }>> {
  return fetchJson("/api/payments/click/webhook", {
    method: "POST",
    body: JSON.stringify({
      click_trans_id: `CLICK-${Date.now().toString().slice(-6)}`,
      merchant_trans_id: orderCode,
      action: 1,
      error: 0,
    }),
  });
}