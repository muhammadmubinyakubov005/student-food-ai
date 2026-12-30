import type { OrderItem, PaymentItem } from "./types";

// ============================================================================
// Pure Manual Card Payment State, Validation & Security Helpers (Frontend)
// - Frontend NEVER marks a payment or order as confirmed on its own.
// - QR & Delivery PIN are strictly hidden until backend confirms payment.
// - Never writes QR, PIN, JWT, or paymentRef to localStorage/sessionStorage.
// ============================================================================

export const KNOWN_ORDER_STATUSES = new Set<OrderItem["status"]>([
  "pending_payment",
  "reserved",
  "confirmed",
  "batched_for_courier",
  "courier_assigned",
  "picked_up",
  "delivered",
  "disputed",
  "refunded",
  "cancelled",
  "expired",
]);

export const SECRET_REVEAL_ORDER_STATUSES = new Set<OrderItem["status"]>([
  "reserved",
  "confirmed",
  "batched_for_courier",
  "courier_assigned",
  "picked_up",
]);

export const COURIER_ACCEPTABLE_ORDER_STATUSES = new Set<OrderItem["status"]>([
  "reserved",
  "confirmed",
  "batched_for_courier",
]);

export const PAYOUT_ELIGIBLE_PAYMENT_STATUSES = new Set<string>([
  "held",
  "succeeded",
  "captured",
  "settled",
]);

const PAYMENT_REF_REGEX = /^[A-Za-z0-9._\-\s]+$/;

export function normalizeOrderStatus(raw: unknown): OrderItem["status"] | "unknown" {
  const s = String(raw ?? "").trim() as OrderItem["status"];
  return KNOWN_ORDER_STATUSES.has(s) ? s : "unknown";
}

export function canRevealOrderSecrets(order: Pick<OrderItem, "status" | "pickupQrCode" | "deliveryPin">): boolean {
  const status = normalizeOrderStatus(order.status);
  if (status === "unknown") return false;
  if (!SECRET_REVEAL_ORDER_STATUSES.has(status)) return false;
  return Boolean((order.pickupQrCode ?? "").trim() || (order.deliveryPin ?? "").trim());
}

export function canCourierAcceptOrder(order: Pick<OrderItem, "status">): boolean {
  const status = normalizeOrderStatus(order.status);
  if (status === "unknown") return false;
  return COURIER_ACCEPTABLE_ORDER_STATUSES.has(status);
}

export function isPayoutEligiblePaymentStatus(status: unknown): boolean {
  return PAYOUT_ELIGIBLE_PAYMENT_STATUSES.has(String(status ?? "").trim());
}

export function validateManualPaymentRef(
  raw: string,
  lang: "uz" | "en" = "uz"
): { valid: boolean; cleaned: string; error?: string } {
  const cleaned = raw.trim();
  if (cleaned.length < 4) {
    return {
      valid: false,
      cleaned,
      error:
        lang === "uz"
          ? "To'lov cheki (payment reference) kamida 4 belgidan iborat bo'lishi shart."
          : "Payment reference must be at least 4 characters.",
    };
  }
  if (cleaned.length > 64) {
    return {
      valid: false,
      cleaned,
      error:
        lang === "uz"
          ? "To'lov cheki 64 belgidan oshmasligi kerak."
          : "Payment reference must not exceed 64 characters.",
    };
  }
  if (!PAYMENT_REF_REGEX.test(cleaned)) {
    return {
      valid: false,
      cleaned,
      error:
        lang === "uz"
          ? "To'lov chekida faqat harf, raqam, bo'shliq, '.', '_' yoki '-' ishlatilishi mumkin."
          : "Payment reference may only contain letters, digits, spaces, '.', '_', or '-'.",
    };
  }
  return { valid: true, cleaned };
}

export function maskPaymentRefUi(raw?: string | null): string {
  const clean = (raw ?? "").trim();
  if (!clean) return "—";
  if (clean.length <= 4) return "****";
  return `****${clean.slice(-4)}`;
}

export function computeDeadlineRemaining(
  deadlineIso: string | null | undefined,
  nowMs: number = Date.now()
): { hasDeadline: boolean; secondsLeft: number; expired: boolean; formatted: string } {
  if (!deadlineIso) {
    return { hasDeadline: false, secondsLeft: 0, expired: false, formatted: "--:--" };
  }
  const ms = new Date(deadlineIso).getTime();
  if (!Number.isFinite(ms)) {
    return { hasDeadline: false, secondsLeft: 0, expired: false, formatted: "--:--" };
  }
  const diffSec = Math.ceil((ms - nowMs) / 1000);
  const secondsLeft = Math.max(0, diffSec);
  const mm = String(Math.floor(secondsLeft / 60)).padStart(2, "0");
  const ss = String(secondsLeft % 60).padStart(2, "0");
  return {
    hasDeadline: true,
    secondsLeft,
    expired: diffSec <= 0,
    formatted: `${mm}:${ss}`,
  };
}

export interface PendingVerificationItem {
  orderId: string;
  orderCode: string;
  studentName: string;
  restaurantName: string;
  amountUsd: number;
  currency: "USD";
  paymentRef: string;
  orderStatus: OrderItem["status"];
  paymentStatus: string;
  paymentDeadlineAt: string | null;
  createdAt: string | null;
}

export function filterPendingVerificationOrders(
  orders: OrderItem[],
  payments: PaymentItem[]
): PendingVerificationItem[] {
  const payByOrderId = new Map<string, PaymentItem>();
  for (const p of payments) {
    if (!payByOrderId.has(p.orderId)) {
      payByOrderId.set(p.orderId, p);
    }
  }

  const out: PendingVerificationItem[] = [];
  for (const ord of orders) {
    const pay = payByOrderId.get(ord.id);
    const isPendingOrd = ord.status === "pending_payment";
    const isPendingPay = pay?.status === "pending_verification";
    if (!isPendingOrd && !isPendingPay) continue;
    // Never include already cancelled/expired/refunded orders in pending queue
    if (ord.status === "cancelled" || ord.status === "expired" || ord.status === "refunded") {
      continue;
    }
    out.push({
      orderId: ord.id,
      orderCode: ord.orderCode,
      studentName: ord.studentName,
      restaurantName: ord.restaurantName,
      amountUsd: Number(pay?.grossAmountUsd ?? ord.totalPaidUsd),
      currency: "USD",
      paymentRef: (ord.paymentRef ?? "").trim() || "—",
      orderStatus: ord.status,
      paymentStatus: pay?.status ?? "pending_verification",
      paymentDeadlineAt: ord.paymentDeadlineAt ?? null,
      createdAt: ord.createdAt ?? pay?.createdAt ?? null,
    });
  }
  return out;
}

export function sanitizeUiApiError(rawError: string | undefined, lang: "uz" | "en" = "uz"): string {
  const msg = (rawError ?? "").trim();
  if (!msg || /postgres:\/\/|relation\s+"|syntax error|stack|ECONNREFUSED|Bearer\s+/i.test(msg)) {
    return lang === "uz"
      ? "Server bilan bog'lanishda xatolik yuz berdi. Iltimos, qayta urinib ko'ring."
      : "An unexpected server error occurred. Please try again.";
  }
  return msg.slice(0, 220);
}

/**
 * Prevents double-click and concurrent parallel actions on the same key (e.g. orderId or checkout).
 */
export function createActionLockController() {
  const active = new Set<string>();
  return {
    isLocked(key: string): boolean {
      return active.has(key);
    },
    async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<{ executed: boolean; value?: T }> {
      if (active.has(key)) {
        return { executed: false };
      }
      active.add(key);
      try {
        const value = await fn();
        return { executed: true, value };
      } finally {
        active.delete(key);
      }
    },
  };
}

/**
 * Maintains a stable idempotency key per checkout fingerprint so duplicate/retried submits
 * reuse the exact same key and never create duplicate orders on the backend.
 */
export function createCheckoutIdempotencyController(
  keyGenerator: () => string = () => `order-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
) {
  let currentFingerprint = "";
  let currentKey = "";
  return {
    getKeyFor(fingerprint: string): string {
      if (currentFingerprint !== fingerprint || !currentKey) {
        currentFingerprint = fingerprint;
        currentKey = keyGenerator();
      }
      return currentKey;
    },
    reset(): void {
      currentFingerprint = "";
      currentKey = "";
    },
  };
}
