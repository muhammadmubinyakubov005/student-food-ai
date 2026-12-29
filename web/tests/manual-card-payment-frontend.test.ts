import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  canCourierAcceptOrder,
  canRevealOrderSecrets,
  computeDeadlineRemaining,
  createActionLockController,
  createCheckoutIdempotencyController,
  filterPendingVerificationOrders,
  isPayoutEligiblePaymentStatus,
  maskPaymentRefUi,
  normalizeOrderStatus,
  sanitizeUiApiError,
  validateManualPaymentRef,
} from "../src/lib/manualPaymentFlow";
import type { OrderItem, PaymentItem } from "../src/lib/types";

function makeOrder(overrides: Partial<OrderItem> = {}): OrderItem {
  return {
    id: "ord-1",
    orderCode: "SF-1001-AAA",
    batchId: "b-1",
    batchTitle: "Samarkand Plov",
    restaurantName: "Osh Markazi",
    studentName: "Azizbek",
    studentDorm: "Dorm #3",
    quantity: 1,
    fulfillmentMode: "self_pickup",
    bringOwnContainer: false,
    unitPriceUsd: 4.5,
    ecoDiscountUsd: 0,
    deliveryFeeUsd: 0,
    totalPaidUsd: 4.5,
    pickupQrCode: "",
    deliveryPin: "",
    courierName: null,
    status: "pending_payment",
    escrowStatus: "held",
    pinIssueFlagged: false,
    paymentMethod: "card_p2p",
    paymentRef: "HUMO-482199",
    paymentDeadlineAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makePayment(overrides: Partial<PaymentItem> = {}): PaymentItem {
  return {
    id: "pay-1",
    orderId: "ord-1",
    orderCode: "SF-1001-AAA",
    provider: "card_p2p",
    providerTxId: "P2P-SF-1001-AAA",
    grossAmountUsd: 4.5,
    restaurantShareUsd: 3.96,
    platformCommissionUsd: 0.54,
    courierShareUsd: 0,
    refundedAmountUsd: 0,
    status: "pending_verification",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("TASK 210: Frontend Manual Card Payment Flow & Security Rules", () => {
  it("1. Validates card_p2p payment_ref strictly and masks reference for UI/logs", () => {
    assert.equal(validateManualPaymentRef("   ", "uz").valid, false);
    assert.equal(validateManualPaymentRef("123", "uz").valid, false);
    assert.equal(validateManualPaymentRef("BAD<script>", "uz").valid, false);

    const ok = validateManualPaymentRef("  HUMO-482199  ", "uz");
    assert.equal(ok.valid, true);
    assert.equal(ok.cleaned, "HUMO-482199");
    assert.equal(maskPaymentRefUi("HUMO-482199"), "****2199");
    assert.equal(maskPaymentRefUi("1234"), "****");
  });

  it("2. Reuses idempotency key on duplicate checkout submit and prevents parallel double-submit", async () => {
    let seq = 0;
    const idem = createCheckoutIdempotencyController(() => `idem-${++seq}`);
    const k1 = idem.getKeyFor("batch-1:self_pickup:0:humo-1234");
    const k2 = idem.getKeyFor("batch-1:self_pickup:0:humo-1234");
    assert.equal(k1, k2, "Duplicate submit with same checkout inputs must reuse idempotency key");

    const k3 = idem.getKeyFor("batch-2:self_pickup:0:humo-1234");
    assert.notEqual(k1, k3, "Different batch must receive a new idempotency key");

    const lock = createActionLockController();
    let backendCalls = 0;
    const submitOnce = () =>
      lock.runExclusive("checkout_submit", async () => {
        backendCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return { ok: true, status: "pending_payment" };
      });

    const [r1, r2, r3] = await Promise.all([submitOnce(), submitOnce(), submitOnce()]);
    assert.equal(backendCalls, 1, "Double-click submit must fire strictly 1 request");
    assert.equal([r1, r2, r3].filter((r) => r.executed).length, 1);
  });

  it("3. Computes payment deadline countdown and flags expiry for backend status refresh", () => {
    const now = Date.parse("2026-12-29T10:00:00.000Z");
    const activeDl = computeDeadlineRemaining("2026-12-29T10:14:30.000Z", now);
    assert.equal(activeDl.hasDeadline, true);
    assert.equal(activeDl.expired, false);
    assert.equal(activeDl.formatted, "14:30");

    const expiredDl = computeDeadlineRemaining("2026-12-29T09:59:59.000Z", now);
    assert.equal(expiredDl.hasDeadline, true);
    assert.equal(expiredDl.expired, true);
    assert.equal(expiredDl.secondsLeft, 0);
  });

  it("4. Strictly hides QR & Delivery PIN in pending_payment, cancelled, expired, refunded, and unknown states", () => {
    // Even if malformed response somehow contained QR/PIN during pending_payment, UI refuses to reveal them
    assert.equal(
      canRevealOrderSecrets(
        makeOrder({ status: "pending_payment", pickupQrCode: "QR-LEAK", deliveryPin: "9999" })
      ),
      false
    );
    assert.equal(
      canRevealOrderSecrets(
        makeOrder({ status: "cancelled", pickupQrCode: "QR-1", deliveryPin: "1111" })
      ),
      false
    );
    assert.equal(
      canRevealOrderSecrets(
        makeOrder({ status: "expired", pickupQrCode: "QR-1", deliveryPin: "1111" })
      ),
      false
    );
    assert.equal(
      canRevealOrderSecrets(
        makeOrder({ status: "refunded", pickupQrCode: "QR-1", deliveryPin: "1111" })
      ),
      false
    );
    assert.equal(
      canRevealOrderSecrets({
        status: "unexpected_status" as OrderItem["status"],
        pickupQrCode: "QR-1",
        deliveryPin: "1111",
      }),
      false
    );

    // Confirmed with backend-provided QR/PIN -> allowed
    assert.equal(
      canRevealOrderSecrets(
        makeOrder({ status: "confirmed", pickupQrCode: "QR-SF-1001", deliveryPin: "4821" })
      ),
      true
    );
  });

  it("5. Filters Admin pending_verification queue accurately and excludes confirmed/cancelled/expired/rejected", () => {
    const orders: OrderItem[] = [
      makeOrder({ id: "ord-pend", orderCode: "SF-PEND", status: "pending_payment", paymentRef: "REF-1111" }),
      makeOrder({ id: "ord-conf", orderCode: "SF-CONF", status: "confirmed", paymentRef: "REF-2222" }),
      makeOrder({ id: "ord-canc", orderCode: "SF-CANC", status: "cancelled", paymentRef: "REF-3333" }),
      makeOrder({ id: "ord-exp", orderCode: "SF-EXP", status: "expired", paymentRef: "REF-4444" }),
    ];
    const payments: PaymentItem[] = [
      makePayment({ id: "p-1", orderId: "ord-pend", orderCode: "SF-PEND", status: "pending_verification" }),
      makePayment({ id: "p-2", orderId: "ord-conf", orderCode: "SF-CONF", status: "held" }),
      makePayment({ id: "p-3", orderId: "ord-canc", orderCode: "SF-CANC", status: "rejected" }),
      makePayment({ id: "p-4", orderId: "ord-exp", orderCode: "SF-EXP", status: "expired" }),
    ];

    const queue = filterPendingVerificationOrders(orders, payments);
    assert.equal(queue.length, 1);
    assert.equal(queue[0].orderCode, "SF-PEND");
    assert.equal(queue[0].paymentRef, "REF-1111");
    assert.equal(queue[0].paymentStatus, "pending_verification");
  });

  it("6, 7, 8 & 9. Admin Confirm/Reject success, unauthorized 401/403 failure, backend refresh, and double-click lock", async () => {
    const lock = createActionLockController();
    let apiCalls = 0;
    let uiOrders: OrderItem[] = [makeOrder({ id: "ord-a", status: "pending_payment" })];

    // Mock backend Confirm endpoint (returns backend-authoritative confirmed status)
    const runAdminConfirm = async (orderId: string, authorized: boolean) =>
      lock.runExclusive(`pay:${orderId}`, async () => {
        apiCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        if (!authorized) {
          return { ok: false, status: 403, error: "Forbidden: role 'student' cannot access this endpoint." };
        }
        uiOrders = uiOrders.map((o) =>
          o.id === orderId ? { ...o, status: "confirmed", pickupQrCode: "QR-REAL", deliveryPin: "7741" } : o
        );
        return { ok: true, status: 200 };
      });

    // Unauthorized request must NOT mutate UI state to confirmed
    const unauth = await runAdminConfirm("ord-a", false);
    assert.equal(unauth.executed, true);
    assert.equal(unauth.value?.ok, false);
    assert.equal(uiOrders[0].status, "pending_payment");

    // Parallel Confirm + Reject double-click on same order -> strictly 1 executes
    apiCalls = 0;
    const [c1, c2] = await Promise.all([
      runAdminConfirm("ord-a", true),
      lock.runExclusive("pay:ord-a", async () => {
        apiCalls += 1;
        return { ok: true };
      }),
    ]);
    assert.equal(apiCalls, 1);
    assert.equal(c1.executed, true);
    assert.equal(c2.executed, false);
    assert.equal(uiOrders[0].status, "confirmed");
  });

  it("10 & 11. Blocks courier acceptance & payout on pending/rejected/expired states and sanitizes internal API errors", () => {
    assert.equal(canCourierAcceptOrder(makeOrder({ status: "pending_payment" })), false);
    assert.equal(canCourierAcceptOrder(makeOrder({ status: "cancelled" })), false);
    assert.equal(canCourierAcceptOrder(makeOrder({ status: "expired" })), false);
    assert.equal(canCourierAcceptOrder(makeOrder({ status: "confirmed" })), true);

    assert.equal(isPayoutEligiblePaymentStatus("pending_verification"), false);
    assert.equal(isPayoutEligiblePaymentStatus("rejected"), false);
    assert.equal(isPayoutEligiblePaymentStatus("expired"), false);
    assert.equal(isPayoutEligiblePaymentStatus("cancelled"), false);
    assert.equal(isPayoutEligiblePaymentStatus("refunded"), false);
    assert.equal(isPayoutEligiblePaymentStatus("held"), true);
    assert.equal(isPayoutEligiblePaymentStatus("settled"), true);

    assert.equal(normalizeOrderStatus("weird_backend_state"), "unknown");
    const safeErr = sanitizeUiApiError("FATAL: relation \"public.orders\" error at postgres://u:p@h", "uz");
    assert.doesNotMatch(safeErr, /postgres:\/\/|public\.orders/i);
  });
});
