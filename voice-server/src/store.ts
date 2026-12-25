import crypto from "node:crypto";
import {
  calculateDynamicPrice,
  calculateBatchCourierEconomics,
  isAccountUnlocked,
  STUDENT_DELIVERY_FEE_USD,
} from "./pricing.js";
import type { AuthActor } from "./middleware/security.js";
import {
  syncAuditToSupabase,
  syncBatchToSupabase,
  syncOrderAndPaymentToSupabase,
  syncPayoutToSupabase,
  syncRefundToSupabase,
  syncVoiceLogToSupabase,
} from "./supabaseSync.js";

export class HttpError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

export type StorageType = "hot" | "chilled" | "bakery" | "ambient";
export type FulfillmentMode = "self_pickup" | "student_delivery";
export type PaymentMethod = "card_p2p" | "payme" | "click" | "demo_escrow";
export const ORDER_CANCEL_WINDOW_MS = 3 * 60_000;
export type OrderStatus =
  | "reserved"
  | "batched_for_courier"
  | "courier_assigned"
  | "picked_up"
  | "delivered"
  | "disputed"
  | "refunded"
  | "cancelled";

export interface RestaurantRecord {
  id: string;
  name: string;
  category: string;
  campusZone: string;
  distanceKm: number;
  walkMinutes: number;
  phone: string;
  commissionRate: number;
  freshnessScore: number;
  redStrikes: number;
  verifiedFresh: boolean;
  verificationStatus: "verified" | "pending" | "suspended";
  totalRecoveredUsd: number;
}

export interface StudentApplicationRecord {
  id: string;
  fullName: string;
  university: string;
  universityEmail: string;
  studentIdCode: string;
  dormRoom: string;
  status: "verified" | "pending" | "rejected";
  createdAt: string;
}

export interface PaymentRecord {
  id: string;
  orderId: string;
  orderCode: string;
  provider: "demo_escrow" | "card_p2p" | "payme" | "click";
  providerTxId: string;
  grossAmountUsd: number;
  restaurantShareUsd: number;
  platformCommissionUsd: number;
  courierShareUsd: number;
  refundedAmountUsd: number;
  payoutBatchId: string | null;
  status: "held" | "released" | "refunded";
  createdAt: string;
  updatedAt: string;
}

export interface PayoutBatchRecord {
  id: string;
  scheduledFor: string;
  totalNetPayoutUsd: number;
  restaurantCount: number;
  status: "scheduled" | "executed";
  executedAt: string | null;
}

export interface FoodBatchRecord {
  id: string;
  restaurantId: string;
  title: string;
  storageType: StorageType;
  dietaryTags: string[];
  allergens: string[];
  cookedAt: string;
  expiresAt: string;
  pickupWindowEnd: string;
  totalWindowMinutes: number;
  originalPrice: number;
  minPrice: number;
  initialQty: number;
  remainingQty: number;
  portionWeightKg: number;
  co2KgPerPortion: number;
  sourceChannel: "voice_ai" | "merchant_web";
  status: "active" | "sold_out" | "expired" | "paused_safety";
  createdAt: string;
}

export interface CourierRecord {
  id: string;
  name: string;
  university: string;
  studentIdCode: string;
  dormName: string;
  phone: string;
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

export interface OrderRecord {
  id: string;
  orderCode: string;
  batchId: string;
  batchTitle: string;
  restaurantId: string;
  restaurantName: string;
  studentName: string;
  studentDorm: string;
  studentAuthUserId: string | null;
  quantity: number;
  fulfillmentMode: FulfillmentMode;
  bringOwnContainer: boolean;
  unitPriceUsd: number;
  ecoDiscountUsd: number;
  deliveryFeeUsd: number;
  totalPaidUsd: number;
  pickupQrCode: string;
  deliveryPin: string;
  courierId: string | null;
  courierName: string | null;
  status: OrderStatus;
  escrowStatus: "held" | "released" | "refunded" | "disputed_hold";
  pinIssueFlagged: boolean;
  pinAttempts: number;
  pinLockedUntil: string | null;
  sourceChannel: "web" | "voice_ai";
  paymentMethod: PaymentMethod;
  paymentRef: string | null;
  createdAt: string;
  cancelDeadlineAt: string;
  cancelledAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
}

export interface DisputeRecord {
  id: string;
  orderId: string;
  orderCode: string;
  targetRole: "student" | "restaurant" | "courier";
  category: string;
  description: string;
  trustWeightUsed: number;
  collusionFlag: boolean;
  crossBuyerFreshYes: number;
  crossBuyerFreshNo: number;
  status: "open" | "investigating" | "upheld" | "dismissed";
  appealState: "none" | "submitted" | "under_review" | "approved" | "rejected";
  createdAt: string;
}

export interface VoiceLogRecord {
  id: string;
  role: "restaurant" | "student" | "courier" | "safety_check";
  direction: "inbound" | "outbound" | "browser_sandbox";
  callerLabel: string;
  summary: string;
  toolCallName?: string;
  transcript: Array<{ speaker: "caller" | "ai" | "tool"; text: string }>;
  createdAt: string;
}

export interface AuditLogRecord {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  detail: string;
  createdAt: string;
}

const SEARCH_STOP_WORDS = new Set([
  "meal",
  "meals",
  "food",
  "dish",
  "dishes",
  "option",
  "options",
  "available",
  "under",
  "near",
  "campus",
  "cheap",
  "discount",
  "evening",
  "tonight",
  "please",
  "any",
  "a",
  "the",
  "for",
  "me",
  "i",
  "want",
  "need",
  "find",
]);

function buildSeedState() {
  const now = Date.now();
  const mins = (m: number) => new Date(now + m * 60_000).toISOString();

  const restaurants: RestaurantRecord[] = [
    {
      id: "rest-1",
      name: "Central Choyxona",
      category: "Choyxona",
      campusZone: "Main Campus",
      distanceKm: 0.35,
      walkMinutes: 5,
      phone: "+998901001001",
      commissionRate: 0.1,
      freshnessScore: 99.1,
      redStrikes: 0,
      verifiedFresh: true,
      verificationStatus: "verified",
      totalRecoveredUsd: 648.5,
    },
    {
      id: "rest-2",
      name: "Campus Bakery & Pastry",
      category: "Bakery",
      campusZone: "North Gate",
      distanceKm: 0.55,
      walkMinutes: 7,
      phone: "+998901001002",
      commissionRate: 0.1,
      freshnessScore: 98.4,
      redStrikes: 0,
      verifiedFresh: true,
      verificationStatus: "verified",
      totalRecoveredUsd: 412.0,
    },
    {
      id: "rest-3",
      name: "Dorm Cafe Express",
      category: "Cafe",
      campusZone: "Dorm #3",
      distanceKm: 0.25,
      walkMinutes: 3,
      phone: "+998901001003",
      commissionRate: 0.12,
      freshnessScore: 95.8,
      redStrikes: 0,
      verifiedFresh: true,
      verificationStatus: "verified",
      totalRecoveredUsd: 295.4,
    },
    {
      id: "rest-4",
      name: "Tashkent Osh Markazi",
      category: "Choyxona",
      campusZone: "South Gate",
      distanceKm: 0.65,
      walkMinutes: 8,
      phone: "+998901001004",
      commissionRate: 0.1,
      freshnessScore: 97.2,
      redStrikes: 0,
      verifiedFresh: true,
      verificationStatus: "pending",
      totalRecoveredUsd: 0,
    },
  ];

  const studentApplications: StudentApplicationRecord[] = [
    {
      id: "stu-app-1",
      fullName: "Azizbek Tursunov",
      university: "Tashkent State University of Economics",
      universityEmail: "aziz@student.edu",
      studentIdCode: "TSUE-2027-0412",
      dormRoom: "Dorm #3, Room 308",
      status: "verified",
      createdAt: mins(-2400),
    },
    {
      id: "stu-app-2",
      fullName: "Dilnoza Karimova",
      university: "Tashkent State University of Economics",
      universityEmail: "dilnoza.k@student.edu",
      studentIdCode: "TSUE-2027-1094",
      dormRoom: "Dorm #2, Room 114",
      status: "pending",
      createdAt: mins(-90),
    },
  ];

  const payments: PaymentRecord[] = [
    {
      id: "pay-101",
      orderId: "ord-101",
      orderCode: "SF-101",
      provider: "demo_escrow",
      providerTxId: "ESC-SF-101",
      grossAmountUsd: 2.4,
      restaurantShareUsd: 1.76,
      platformCommissionUsd: 0.19,
      courierShareUsd: 0.45,
      refundedAmountUsd: 0,
      payoutBatchId: null,
      status: "held",
      createdAt: mins(-12),
      updatedAt: mins(-12),
    },
  ];

  const payoutHistory: PayoutBatchRecord[] = [
    {
      id: "payout-prev-1",
      scheduledFor: mins(-10080),
      totalNetPayoutUsd: 384.2,
      restaurantCount: 3,
      status: "executed",
      executedAt: mins(-10020),
    },
  ];

  const batches: FoodBatchRecord[] = [
    {
      id: "batch-1",
      restaurantId: "rest-1",
      title: "Evening Samarkand Plov + Achichuk",
      storageType: "hot",
      dietaryTags: ["halal"],
      allergens: [],
      cookedAt: mins(-85),
      expiresAt: mins(120),
      pickupWindowEnd: mins(95),
      totalWindowMinutes: 150,
      originalPrice: 4.5,
      minPrice: 1.35,
      initialQty: 12,
      remainingQty: 9,
      portionWeightKg: 0.45,
      co2KgPerPortion: 1.25,
      sourceChannel: "voice_ai",
      status: "active",
      createdAt: mins(-30),
    },
    {
      id: "batch-2",
      restaurantId: "rest-1",
      title: "Tandoor Beef Samsa (Pair)",
      storageType: "bakery",
      dietaryTags: ["halal"],
      allergens: ["gluten"],
      cookedAt: mins(-60),
      expiresAt: mins(180),
      pickupWindowEnd: mins(110),
      totalWindowMinutes: 150,
      originalPrice: 2.8,
      minPrice: 0.9,
      initialQty: 10,
      remainingQty: 6,
      portionWeightKg: 0.28,
      co2KgPerPortion: 0.78,
      sourceChannel: "voice_ai",
      status: "active",
      createdAt: mins(-25),
    },
    {
      id: "batch-3",
      restaurantId: "rest-2",
      title: "Student Mystery Bakery Box",
      storageType: "bakery",
      dietaryTags: [],
      allergens: ["gluten", "dairy"],
      cookedAt: mins(-110),
      expiresAt: mins(240),
      pickupWindowEnd: mins(60),
      totalWindowMinutes: 120,
      originalPrice: 5.0,
      minPrice: 1.5,
      initialQty: 8,
      remainingQty: 5,
      portionWeightKg: 0.6,
      co2KgPerPortion: 1.05,
      sourceChannel: "voice_ai",
      status: "active",
      createdAt: mins(-20),
    },
    {
      id: "batch-4",
      restaurantId: "rest-3",
      title: "Hot Hand-Pulled Lagman Bowl",
      storageType: "hot",
      dietaryTags: ["halal"],
      allergens: ["gluten"],
      cookedAt: mins(-45),
      expiresAt: mins(110),
      pickupWindowEnd: mins(28),
      totalWindowMinutes: 120,
      originalPrice: 4.0,
      minPrice: 1.2,
      initialQty: 7,
      remainingQty: 4,
      portionWeightKg: 0.5,
      co2KgPerPortion: 1.15,
      sourceChannel: "merchant_web",
      status: "active",
      createdAt: mins(-15),
    },
  ];

  const couriers: CourierRecord[] = [
    {
      id: "cour-1",
      name: "Madina Aliyeva",
      university: "TSUE",
      studentIdCode: "TSUE-2027-0889",
      dormName: "Dorm #1",
      phone: "+998902002002",
      isOnline: true,
      transportMode: "walk",
      trustTier: 2,
      maxBatchSize: 4,
      completedDeliveries: 24,
      ratingAvg: 4.95,
      agreementAcceptedAt: mins(-43200),
      rollingReserveUsd: 4.0,
      totalEarningsUsd: 68.4,
      suspendedUntil: null,
      unpaidDebtUsd: 0,
    },
    {
      id: "cour-2",
      name: "Sardor Mirzaev",
      university: "TSUE",
      studentIdCode: "TSUE-2027-1124",
      dormName: "Dorm #3",
      phone: "+998902002003",
      isOnline: false,
      transportMode: "bike",
      trustTier: 1,
      maxBatchSize: 1,
      completedDeliveries: 3,
      ratingAvg: 4.8,
      agreementAcceptedAt: mins(-10080),
      rollingReserveUsd: 2.0,
      totalEarningsUsd: 7.6,
      suspendedUntil: null,
      unpaidDebtUsd: 0,
    },
  ];

  const orders: OrderRecord[] = [
    {
      id: "ord-101",
      orderCode: "SF-101",
      batchId: "batch-1",
      batchTitle: "Evening Samarkand Plov + Achichuk",
      restaurantId: "rest-1",
      restaurantName: "Central Choyxona",
      studentName: "Azizbek Tursunov",
      studentDorm: "Dorm #3, Room 308",
      studentAuthUserId: null,
      quantity: 1,
      fulfillmentMode: "student_delivery",
      bringOwnContainer: false,
      unitPriceUsd: 1.95,
      ecoDiscountUsd: 0,
      deliveryFeeUsd: 0.45,
      totalPaidUsd: 2.4,
      pickupQrCode: "QR-CHOY-101",
      deliveryPin: "4829",
      courierId: "cour-1",
      courierName: "Madina Aliyeva",
      status: "courier_assigned",
      escrowStatus: "held",
      pinIssueFlagged: false,
      pinAttempts: 0,
      pinLockedUntil: null,
      sourceChannel: "voice_ai",
      paymentMethod: "card_p2p",
      paymentRef: "PILOT-101",
      createdAt: mins(-12),
      cancelDeadlineAt: mins(-9),
      cancelledAt: null,
      pickedUpAt: null,
      deliveredAt: null,
    },
  ];

  const disputes: DisputeRecord[] = [
    {
      id: "dsp-1",
      orderId: "ord-990",
      orderCode: "SF-099",
      targetRole: "restaurant",
      category: "food_quality",
      description:
        "Cluster alert: 4 new accounts from the same IP submitted 1-star ratings on Dorm Cafe Express; 7 independent buyers marked Fresh.",
      trustWeightUsed: 0.1,
      collusionFlag: true,
      crossBuyerFreshYes: 7,
      crossBuyerFreshNo: 1,
      status: "investigating",
      appealState: "under_review",
      createdAt: mins(-180),
    },
  ];

  const voiceLogs: VoiceLogRecord[] = [
    {
      id: "vl-1",
      role: "restaurant",
      direction: "inbound",
      callerLabel: "Central Choyxona (+998901001001)",
      summary: "Published 12 portions of Samarkand Plov via Voice AI",
      toolCallName: "publish_surplus_batch",
      transcript: [
        {
          speaker: "caller",
          text: "We have 12 portions of Samarkand plov left, hot and halal, closing in 95 minutes.",
        },
        {
          speaker: "tool",
          text: "publish_surplus_batch(title='Evening Samarkand Plov', qty=12, storage='hot', allergens=['halal'])",
        },
        {
          speaker: "ai",
          text: "Done! I priced it dynamically starting at $1.95 (57% off) with a $1.35 safety floor and published it live for verified students.",
        },
      ],
      createdAt: mins(-30),
    },
  ];

  const auditLogs: AuditLogRecord[] = [
    {
      id: "aud-1",
      action: "BATCH_PUBLISHED",
      entityType: "food_batch",
      entityId: "batch-1",
      detail: "Voice AI published 12x Evening Samarkand Plov with mandatory expiry & halal metadata.",
      createdAt: mins(-30),
    },
  ];

  const impact = {
    totalMealsRescued: 312,
    totalFoodKgRescued: 146.4,
    totalCo2KgPrevented: 368.9,
    totalStudentSavingsUsd: 824.5,
    totalRestaurantRecoveredUsd: 1355.9,
    totalCourierEarningsUsd: 214.8,
  };

  return {
    restaurants,
    studentApplications,
    batches,
    couriers,
    orders,
    payments,
    payoutHistory,
    disputes,
    voiceLogs,
    auditLogs,
    impact,
  };
}

class LiveCampusStore {
  restaurants: RestaurantRecord[] = [];
  studentApplications: StudentApplicationRecord[] = [];
  batches: FoodBatchRecord[] = [];
  couriers: CourierRecord[] = [];
  orders: OrderRecord[] = [];
  payments: PaymentRecord[] = [];
  payoutHistory: PayoutBatchRecord[] = [];
  disputes: DisputeRecord[] = [];
  voiceLogs: VoiceLogRecord[] = [];
  auditLogs: AuditLogRecord[] = [];
  impact = buildSeedState().impact;

  constructor() {
    this.hydrateFromSeed();
  }

  private hydrateFromSeed() {
    const seed = buildSeedState();
    this.restaurants = seed.restaurants;
    this.studentApplications = seed.studentApplications;
    this.batches = seed.batches;
    this.couriers = seed.couriers;
    this.orders = seed.orders;
    this.payments = seed.payments;
    this.payoutHistory = seed.payoutHistory;
    this.disputes = seed.disputes;
    this.voiceLogs = seed.voiceLogs;
    this.auditLogs = seed.auditLogs;
    this.impact = seed.impact;
  }

  private ensureFreshDemoWindow() {
    const now = Date.now();
    const seedIds = new Set(["batch-1", "batch-2", "batch-3", "batch-4"]);
    const anyActiveHasTime = this.batches.some(
      (b) => b.status === "active" && b.remainingQty > 0 && new Date(b.pickupWindowEnd).getTime() > now + 60_000
    );
    if (anyActiveHasTime) return;

    const freshDefaults: Record<string, { windowMin: number; expireMin: number; cookedAgoMin: number }> = {
      "batch-1": { windowMin: 95, expireMin: 120, cookedAgoMin: 85 },
      "batch-2": { windowMin: 110, expireMin: 180, cookedAgoMin: 60 },
      "batch-3": { windowMin: 60, expireMin: 240, cookedAgoMin: 110 },
      "batch-4": { windowMin: 28, expireMin: 110, cookedAgoMin: 45 },
    };

    for (const b of this.batches) {
      if (seedIds.has(b.id) && b.status === "active" && b.remainingQty > 0) {
        const d = freshDefaults[b.id];
        b.cookedAt = new Date(now - d.cookedAgoMin * 60_000).toISOString();
        b.pickupWindowEnd = new Date(now + d.windowMin * 60_000).toISOString();
        b.expiresAt = new Date(now + d.expireMin * 60_000).toISOString();
      }
    }
  }

  private addAudit(action: string, entityType: string, entityId: string, detail: string) {
    const entry: AuditLogRecord = {
      id: `aud-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      action,
      entityType,
      entityId,
      detail,
      createdAt: new Date().toISOString(),
    };
    this.auditLogs.unshift(entry);
    void syncAuditToSupabase(entry);
  }

  private getNextSundayIso(): string {
    const d = new Date();
    const day = d.getUTCDay();
    const daysUntilSunday = day === 0 ? 7 : 7 - day;
    d.setUTCDate(d.getUTCDate() + daysUntilSunday);
    d.setUTCHours(18, 0, 0, 0);
    return d.toISOString();
  }

  getWeeklyPayouts() {
    const rows = this.restaurants.map((rest) => {
      const restPayments = this.payments.filter((p) => {
        const order = this.orders.find((o) => o.id === p.orderId);
        return order?.restaurantId === rest.id && p.status !== "refunded" && !p.payoutBatchId;
      });
      const pendingNetUsd = Math.round(
        restPayments.reduce((sum, p) => sum + p.restaurantShareUsd, 0) * 100
      ) / 100;
      const pendingCommissionUsd = Math.round(
        restPayments.reduce((sum, p) => sum + p.platformCommissionUsd, 0) * 100
      ) / 100;
      const grossUsd = Math.round((pendingNetUsd + pendingCommissionUsd) * 100) / 100;

      return {
        restaurantId: rest.id,
        restaurantName: rest.name,
        commissionRate: rest.commissionRate,
        ordersCount: restPayments.length,
        grossUsd,
        commissionUsd: pendingCommissionUsd,
        netPayoutUsd: pendingNetUsd,
        totalRecoveredAllTimeUsd: rest.totalRecoveredUsd,
      };
    });

    const totalPendingNetUsd = Math.round(
      rows.reduce((sum, r) => sum + r.netPayoutUsd, 0) * 100
    ) / 100;

    return {
      nextSundayIso: this.getNextSundayIso(),
      totalPendingNetUsd,
      rows,
      history: this.payoutHistory.slice(0, 10),
    };
  }

  getEnrichedBatches() {
    this.ensureFreshDemoWindow();
    return this.batches.map((b) => {
      const restaurant = this.restaurants.find((r) => r.id === b.restaurantId);
      const minutesLeft = Math.max(0, Math.round((new Date(b.pickupWindowEnd).getTime() - Date.now()) / 60_000));
      const priceInfo = calculateDynamicPrice({
        originalPrice: b.originalPrice,
        minPrice: b.minPrice,
        totalWindowMinutes: b.totalWindowMinutes,
        minutesLeft,
        initialQty: b.initialQty,
        remainingQty: b.remainingQty,
      });
      return {
        ...b,
        restaurantName: restaurant?.name ?? "Campus Partner",
        category: restaurant?.category ?? "",
        campusZone: restaurant?.campusZone ?? "",
        distanceKm: restaurant?.distanceKm ?? 0.4,
        walkMinutes: restaurant?.walkMinutes ?? 5,
        freshnessScore: restaurant?.freshnessScore ?? 98,
        verifiedFresh: restaurant?.verifiedFresh ?? true,
        minutesLeft,
        ...priceInfo,
      };
    });
  }

  getSnapshot() {
    return {
      restaurants: this.restaurants,
      studentApplications: this.studentApplications,
      batches: this.getEnrichedBatches(),
      couriers: this.couriers.map((c) => ({
        ...c,
        access: isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd),
      })),
      orders: this.orders,
      payments: this.payments,
      weeklyPayouts: this.getWeeklyPayouts(),
      disputes: this.disputes,
      voiceLogs: this.voiceLogs.slice(0, 30),
      auditLogs: this.auditLogs.slice(0, 40),
      impact: this.impact,
      onlineCourierCount: this.couriers.filter(
        (c) => c.isOnline && isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd).unlocked
      ).length,
    };
  }

  getSnapshotForActor(actor: AuthActor) {
    const isAdmin = actor.authenticated && actor.isActive && actor.role === "admin";
    const isRestaurant = actor.authenticated && actor.isActive && actor.role === "restaurant";
    const isStudentOrCourier =
      actor.authenticated &&
      actor.isActive &&
      (actor.role === "student" || actor.role === "courier");

    const safeRestaurants = this.restaurants.map((r) =>
      isAdmin ? r : { ...r, phone: "" }
    );

    const safeCouriers = this.couriers.map((c) => {
      const access = isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd);
      if (isAdmin) {
        return { ...c, access };
      }
      if (!actor.authenticated) {
        return {
          id: c.id,
          name: c.name,
          university: c.university,
          studentIdCode: "",
          dormName: c.dormName,
          phone: "",
          isOnline: c.isOnline,
          transportMode: c.transportMode,
          trustTier: c.trustTier,
          maxBatchSize: c.maxBatchSize,
          completedDeliveries: c.completedDeliveries,
          ratingAvg: c.ratingAvg,
          agreementAcceptedAt: null,
          rollingReserveUsd: 0,
          totalEarningsUsd: 0,
          suspendedUntil: null,
          unpaidDebtUsd: 0,
          access,
        };
      }
      return {
        ...c,
        phone: "",
        studentIdCode: "",
        rollingReserveUsd: 0,
        totalEarningsUsd: 0,
        unpaidDebtUsd: 0,
        access,
      };
    });

    let safeOrders: OrderRecord[] = [];
    if (isAdmin) {
      safeOrders = this.orders.map((o) => ({
        ...o,
        deliveryPin: "****",
      }));
    } else if (isRestaurant) {
      // Restaurants verify Pickup QR only; NEVER receive buyer's secret delivery PIN
      safeOrders = this.orders.map((o) => ({
        ...o,
        deliveryPin: "",
      }));
    } else if (isStudentOrCourier) {
      const activeDeliveryStatuses = new Set<OrderStatus>([
        "batched_for_courier",
        "courier_assigned",
        "picked_up",
      ]);
      safeOrders = this.orders
        .filter((o) => {
          const isOwner = Boolean(actor.authUserId && o.studentAuthUserId === actor.authUserId);
          const isDeliveryQueue =
            o.fulfillmentMode === "student_delivery" && activeDeliveryStatuses.has(o.status);
          return isOwner || isDeliveryQueue;
        })
        .map((o) => {
          const isOwner = Boolean(actor.authUserId && o.studentAuthUserId === actor.authUserId);
          if (isOwner) {
            const canShowPin =
              o.status === "reserved" ||
              o.status === "batched_for_courier" ||
              o.status === "courier_assigned" ||
              o.status === "picked_up";
            const pinLocked = Boolean(
              o.pinLockedUntil && Date.now() < new Date(o.pinLockedUntil).getTime()
            );
            return {
              ...o,
              deliveryPin: canShowPin && !pinLocked ? o.deliveryPin : "",
            };
          }
          // Non-owner courier sees delivery task ONLY — NEVER buyer's PIN or QR!
          return {
            ...o,
            deliveryPin: "",
            pickupQrCode: "",
          };
        });
    }

    return {
      restaurants: safeRestaurants,
      studentApplications: isAdmin ? this.studentApplications : [],
      batches: this.getEnrichedBatches(),
      couriers: safeCouriers,
      orders: safeOrders,
      payments: isAdmin ? this.payments : [],
      weeklyPayouts: isAdmin ? this.getWeeklyPayouts() : null,
      disputes: isAdmin ? this.disputes : [],
      voiceLogs: isAdmin ? this.voiceLogs.slice(0, 30) : [],
      auditLogs: isAdmin ? this.auditLogs.slice(0, 40) : [],
      impact: this.impact,
      onlineCourierCount: this.couriers.filter(
        (c) => c.isOnline && isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd).unlocked
      ).length,
    };
  }

  publishBatch(params: {
    restaurantId?: string;
    title: string;
    quantity: number;
    originalPrice?: number;
    minPrice?: number;
    minutesUntilClose?: number;
    storageType?: StorageType;
    dietaryTags?: string[];
    allergens?: string[];
    sourceChannel?: "voice_ai" | "merchant_web";
  }) {
    const rest = this.restaurants.find((r) => r.id === params.restaurantId) ?? this.restaurants[0];
    const orig = Math.max(1.5, params.originalPrice ?? 4.0);
    const min = Math.min(orig * 0.65, Math.max(0.8, params.minPrice ?? Number((orig * 0.3).toFixed(2))));
    const windowMin = Math.max(20, Math.min(240, params.minutesUntilClose ?? 90));
    const rawAllergens = Array.isArray(params.allergens)
      ? params.allergens.map((a) => String(a).trim().toLowerCase()).filter(Boolean)
      : [];
    const rawDietary = Array.isArray(params.dietaryTags)
      ? params.dietaryTags.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
      : [];
    // Never classify 'halal' as an allergen
    const cleanedAllergens = rawAllergens.filter((a) => a !== "halal");
    const migratedDietary = Array.from(
      new Set([...rawDietary, ...(rawAllergens.includes("halal") ? ["halal"] : [])])
    );

    const batch: FoodBatchRecord = {
      id: `batch-${Date.now()}`,
      restaurantId: rest.id,
      title: params.title,
      storageType: params.storageType ?? "hot",
      dietaryTags: migratedDietary,
      allergens: cleanedAllergens,
      cookedAt: new Date(Date.now() - 45 * 60_000).toISOString(),
      expiresAt: new Date(Date.now() + (windowMin + 45) * 60_000).toISOString(),
      pickupWindowEnd: new Date(Date.now() + windowMin * 60_000).toISOString(),
      totalWindowMinutes: Math.max(windowMin, 90),
      originalPrice: Number(orig.toFixed(2)),
      minPrice: Number(min.toFixed(2)),
      initialQty: Math.max(1, params.quantity),
      remainingQty: Math.max(1, params.quantity),
      portionWeightKg: 0.45,
      co2KgPerPortion: 1.15,
      sourceChannel: params.sourceChannel ?? "voice_ai",
      status: "active",
      createdAt: new Date().toISOString(),
    };
    this.batches.unshift(batch);
    void syncBatchToSupabase(batch);
    this.addAudit("BATCH_PUBLISHED", "food_batch", batch.id, `${batch.sourceChannel} added ${batch.initialQty}x ${batch.title}`);
    return this.getEnrichedBatches().find((b) => b.id === batch.id)!;
  }

  searchMeals(maxBudgetUsd = 5, query = "") {
    const budget = Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0 ? maxBudgetUsd : 5;
    const candidates = this.getEnrichedBatches()
      .filter((b) => b.status === "active" && b.remainingQty > 0 && b.currentPrice <= budget)
      .sort((a, b) => a.currentPrice - b.currentPrice);

    const uzSynonyms: Record<string, string> = {
      issiq: "hot",
      halol: "halal",
      palov: "plov",
      osh: "plov",
      somsa: "samsa",
      lagmon: "lagman",
      pishiriq: "bakery",
      shirinlik: "bakery",
      non: "bakery",
      sovuq: "chilled",
      salqin: "chilled",
      taom: "",
      ovqat: "",
      yegulik: "",
      qanday: "",
      bor: "",
      arzon: "",
    };

    const tokens = query
      .toLowerCase()
      .replace(/['‘’`]/g, "")
      .split(/[^a-z0-9]+/)
      .map((tok) => (tok in uzSynonyms ? uzSynonyms[tok] : tok))
      .filter((tok) => tok.length > 1 && !SEARCH_STOP_WORDS.has(tok));

    if (tokens.length === 0) {
      return candidates;
    }

    const haystack = (b: (typeof candidates)[number]) =>
      `${b.title} ${b.restaurantName} ${b.storageType} ${b.dietaryTags.join(" ")} ${b.allergens.join(" ")} ${b.category} ${b.campusZone}`.toLowerCase();

    const allMatch = candidates.filter((b) => {
      const text = haystack(b);
      return tokens.every((tok) => text.includes(tok));
    });
    if (allMatch.length > 0) return allMatch;

    const anyMatch = candidates.filter((b) => {
      const text = haystack(b);
      return tokens.some((tok) => text.includes(tok));
    });
    return anyMatch;
  }

  createOrder(params: {
    batchId: string;
    quantity?: number;
    studentName?: string;
    studentDorm?: string;
    studentAuthUserId?: string | null;
    fulfillmentMode?: FulfillmentMode;
    bringOwnContainer?: boolean;
    sourceChannel?: "web" | "voice_ai";
    paymentMethod?: PaymentMethod;
    paymentRef?: string;
  }) {
    const raw = this.batches.find((b) => b.id === params.batchId);
    if (!raw) {
      throw new HttpError(404, "BATCH_NOT_FOUND", "Taom topilmadi.");
    }
    if (raw.status !== "active") {
      throw new HttpError(
        409,
        "BATCH_INACTIVE",
        `Bu taom hozir buyurtma uchun faol emas (${raw.status}).`
      );
    }
    const nowMs = Date.now();
    const pickupEndMs = new Date(raw.pickupWindowEnd).getTime();
    const expiresMs = new Date(raw.expiresAt).getTime();
    if (
      !Number.isFinite(pickupEndMs) ||
      !Number.isFinite(expiresMs) ||
      nowMs >= pickupEndMs ||
      nowMs >= expiresMs
    ) {
      raw.status = "expired";
      throw new HttpError(
        409,
        "BATCH_EXPIRED",
        "Ushbu taomning olish yoki yaroqlilik muddati tugagan."
      );
    }

    const reqQty = Number(params.quantity ?? 1);
    if (!Number.isInteger(reqQty) || reqQty < 1 || reqQty > 2) {
      throw new HttpError(400, "INVALID_QUANTITY", "Miqdor 1 yoki 2 ta bo'lishi kerak.");
    }
    if (raw.remainingQty < reqQty) {
      throw new HttpError(
        409,
        "INSUFFICIENT_STOCK",
        `Faqat ${raw.remainingQty} ta porsiya qolgan.`
      );
    }

    const enriched = this.getEnrichedBatches().find((b) => b.id === raw.id)!;
    const qty = reqQty;

    raw.remainingQty -= qty;
    if (raw.remainingQty === 0) raw.status = "sold_out";

    const mode: FulfillmentMode = params.fulfillmentMode ?? "self_pickup";
    const ecoBonus = mode === "self_pickup" && params.bringOwnContainer;
    const subtotal = enriched.currentPrice * qty;
    const ecoDiscountUsd = ecoBonus ? Math.round(subtotal * 0.05 * 100) / 100 : 0;
    const activeCourier = this.couriers.find((c) => c.isOnline && isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd).unlocked);
    const deliveryFeeUsd = mode === "student_delivery" ? STUDENT_DELIVERY_FEE_USD : 0;
    const totalPaidUsd = Math.round((subtotal - ecoDiscountUsd + deliveryFeeUsd) * 100) / 100;
    const pin = String(crypto.randomInt(1000, 10000));
    const codeNum = 100 + this.orders.length + 1;
    const qrToken = crypto.randomBytes(4).toString("hex").toUpperCase();

    const sourceChannel: "web" | "voice_ai" = params.sourceChannel === "voice_ai" ? "voice_ai" : "web";
    const allowedMethods: PaymentMethod[] = ["card_p2p", "payme", "click", "demo_escrow"];
    const paymentMethod: PaymentMethod =
      params.paymentMethod && allowedMethods.includes(params.paymentMethod)
        ? params.paymentMethod
        : sourceChannel === "voice_ai"
        ? "demo_escrow"
        : "card_p2p";
    const paymentRef = typeof params.paymentRef === "string" && params.paymentRef.trim()
      ? params.paymentRef.trim().slice(0, 64)
      : null;

    const createdMs = Date.now();
    const createdAtIso = new Date(createdMs).toISOString();
    const cancelDeadlineIso = new Date(createdMs + ORDER_CANCEL_WINDOW_MS).toISOString();

    const order: OrderRecord = {
      id: `ord-${createdMs}-${crypto.randomBytes(2).toString("hex")}`,
      orderCode: `SF-${codeNum}`,
      batchId: enriched.id,
      batchTitle: enriched.title,
      restaurantId: enriched.restaurantId,
      restaurantName: enriched.restaurantName,
      studentName: params.studentName ?? "Verified Student",
      studentDorm: params.studentDorm ?? "Dorm #3, Room 210",
      studentAuthUserId: params.studentAuthUserId ?? null,
      quantity: qty,
      fulfillmentMode: mode,
      bringOwnContainer: Boolean(ecoBonus),
      unitPriceUsd: enriched.currentPrice,
      ecoDiscountUsd,
      deliveryFeeUsd,
      totalPaidUsd,
      pickupQrCode: `QR-${codeNum}-${qrToken}`,
      deliveryPin: pin,
      courierId: mode === "student_delivery" && activeCourier ? activeCourier.id : null,
      courierName: mode === "student_delivery" && activeCourier ? activeCourier.name : null,
      status: mode === "student_delivery" ? (activeCourier ? "courier_assigned" : "batched_for_courier") : "reserved",
      escrowStatus: "held",
      pinIssueFlagged: false,
      pinAttempts: 0,
      pinLockedUntil: null,
      sourceChannel,
      paymentMethod,
      paymentRef,
      createdAt: createdAtIso,
      cancelDeadlineAt: cancelDeadlineIso,
      cancelledAt: null,
      pickedUpAt: null,
      deliveredAt: null,
    };

    this.orders.unshift(order);

    const rest = this.restaurants.find((r) => r.id === order.restaurantId);
    const commRate = rest?.commissionRate ?? 0.12;
    const foodNet = Math.max(0, subtotal - ecoDiscountUsd);
    const platformCommissionUsd = Math.round(foodNet * commRate * 100) / 100;
    const restaurantShareUsd = Math.round((foodNet - platformCommissionUsd) * 100) / 100;
    const paymentRecord: PaymentRecord = {
      id: `pay-${createdMs}`,
      orderId: order.id,
      orderCode: order.orderCode,
      provider: paymentMethod,
      providerTxId: paymentRef ? `P2P-${paymentRef}` : `ESC-${order.orderCode}`,
      grossAmountUsd: order.totalPaidUsd,
      restaurantShareUsd,
      platformCommissionUsd,
      courierShareUsd: deliveryFeeUsd,
      refundedAmountUsd: 0,
      payoutBatchId: null,
      status: "held",
      createdAt: createdAtIso,
      updatedAt: createdAtIso,
    };
    this.payments.unshift(paymentRecord);
    void syncOrderAndPaymentToSupabase({
      orderCode: order.orderCode,
      restaurantId: order.restaurantId,
      totalPaidUsd: order.totalPaidUsd,
      provider: paymentRecord.provider,
      providerTxId: paymentRecord.providerTxId,
    });

    this.addAudit(
      "ORDER_CREATED",
      "order",
      order.id,
      `${order.orderCode} (${mode}, ${paymentMethod}${paymentRef ? `:${paymentRef}` : ""}) held $${order.totalPaidUsd.toFixed(2)}. Cancel deadline: ${cancelDeadlineIso}.`
    );
    return order;
  }

  cancelOrder(orderId: string, actor?: AuthActor) {
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) {
      throw new HttpError(404, "ORDER_NOT_FOUND", "Buyurtma topilmadi.");
    }
    if (actor && actor.role !== "admin") {
      if (!order.studentAuthUserId || order.studentAuthUserId !== actor.authUserId) {
        throw new HttpError(
          403,
          "FORBIDDEN_ORDER_ACCESS",
          "Faqat o'z buyurtmangizni bekor qilishingiz mumkin."
        );
      }
    }
    if (order.status === "cancelled") {
      throw new HttpError(409, "ALREADY_CANCELLED", "Bu buyurtma allaqachon bekor qilingan.");
    }
    if (
      order.status === "picked_up" ||
      order.status === "delivered" ||
      order.status === "refunded" ||
      order.status === "disputed"
    ) {
      throw new HttpError(
        409,
        "CANCEL_LOCKED_STATUS",
        "Taom olib ketilgan yoki yakunlangan — buyurtmani bekor qilib bo'lmaydi."
      );
    }

    const deadlineMs = new Date(order.cancelDeadlineAt).getTime();
    if (!Number.isFinite(deadlineMs) || Date.now() > deadlineMs) {
      throw new HttpError(
        409,
        "CANCEL_WINDOW_EXPIRED",
        "Bekor qilish muddati (3 daqiqa) tugagan — endi bekor qilib bo'lmaydi."
      );
    }

    const nowIso = new Date().toISOString();
    order.status = "cancelled";
    order.escrowStatus = "refunded";
    order.cancelledAt = nowIso;

    const batch = this.batches.find((b) => b.id === order.batchId);
    if (batch) {
      batch.remainingQty = Math.min(batch.initialQty, batch.remainingQty + order.quantity);
      if (batch.status === "sold_out" && batch.remainingQty > 0) {
        batch.status = "active";
      }
    }

    const payment = this.payments.find((p) => p.orderId === order.id || p.orderCode === order.orderCode);
    if (payment) {
      payment.status = "refunded";
      payment.refundedAmountUsd = payment.grossAmountUsd;
      payment.updatedAt = nowIso;
    }

    void syncRefundToSupabase({
      orderCode: order.orderCode,
      amountUsd: order.totalPaidUsd,
      reason: "Student cancelled within 3-minute window",
    });

    this.addAudit(
      "ORDER_CANCELLED_BY_STUDENT",
      "order",
      order.id,
      `${order.orderCode} cancelled within 3-min window. Stock restored (+${order.quantity}).`
    );
    return order;
  }

  confirmPickupQr(orderId: string, qrCode: string) {
    const cleanQr = String(qrCode ?? "").trim().toUpperCase();
    if (!cleanQr) {
      throw new HttpError(400, "QR_REQUIRED", "Pickup QR kodi kiritilishi shart.");
    }
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) {
      throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
    }
    if (order.status === "picked_up") {
      throw new HttpError(409, "ALREADY_PICKED_UP", "Bu buyurtma allaqachon olib ketilgan.");
    }
    if (
      order.status === "cancelled" ||
      order.status === "delivered" ||
      order.status === "refunded" ||
      order.status === "disputed"
    ) {
      throw new HttpError(
        409,
        "INVALID_ORDER_STATUS",
        "Ushbu holatdagi buyurtmani olib ketib bo'lmaydi."
      );
    }

    const expectedQr = order.pickupQrCode.trim().toUpperCase();
    const hA = crypto.createHash("sha256").update(cleanQr, "utf8").digest();
    const hB = crypto.createHash("sha256").update(expectedQr, "utf8").digest();
    if (!crypto.timingSafeEqual(hA, hB)) {
      throw new HttpError(403, "INVALID_QR_CODE", "Pickup QR kodi noto'g'ri.");
    }

    order.status = "picked_up";
    order.pickedUpAt = new Date().toISOString();
    this.addAudit("HANDSHAKE_1_PICKUP_QR", "order", order.id, `Courier verified pickup QR at ${order.restaurantName}.`);
    return order;
  }

  verifyDeliveryPin(orderId: string, pin: string) {
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) {
      throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found");
    }
    if (order.status === "cancelled") {
      throw new HttpError(409, "ORDER_CANCELLED", "Cancelled order cannot be delivered.");
    }
    if (order.status === "delivered") {
      throw new HttpError(409, "ALREADY_DELIVERED", "Order is already delivered.");
    }
    if (order.status !== "picked_up") {
      throw new HttpError(
        409,
        "PICKUP_REQUIRED",
        "Buyurtma avval Pickup QR kodi bilan olib ketilishi shart."
      );
    }

    const nowMs = Date.now();
    if (order.pinLockedUntil && nowMs < new Date(order.pinLockedUntil).getTime()) {
      throw new HttpError(
        429,
        "PIN_LOCKED",
        "PIN 5 marta xato kiritildi — 15 daqiqadan keyin urinib ko'ring."
      );
    }

    const provided = String(pin ?? "").trim();
    const hA = crypto.createHash("sha256").update(provided, "utf8").digest();
    const hB = crypto.createHash("sha256").update(order.deliveryPin.trim(), "utf8").digest();
    if (!provided || !crypto.timingSafeEqual(hA, hB)) {
      order.pinAttempts = (order.pinAttempts ?? 0) + 1;
      if (order.pinAttempts >= 5) {
        order.pinLockedUntil = new Date(nowMs + 15 * 60_000).toISOString();
        this.addAudit(
          "PIN_BRUTE_FORCE_LOCKED",
          "order",
          order.id,
          `${order.orderCode} locked for 15 minutes after 5 invalid PIN attempts.`
        );
        throw new HttpError(
          429,
          "PIN_LOCKED",
          "PIN 5 marta xato kiritildi — buyurtma 15 daqiqaga bloklandi."
        );
      }
      throw new HttpError(
        400,
        "INVALID_PIN",
        `Noto'g'ri PIN kodi (${order.pinAttempts}/5 urinish). Taomni topshirmang.`
      );
    }

    order.pinAttempts = 0;
    order.pinLockedUntil = null;
    order.status = "delivered";
    order.escrowStatus = "released";
    order.deliveredAt = new Date().toISOString();

    const pay = this.payments.find((p) => p.orderId === order.id || p.orderCode === order.orderCode);
    if (pay) {
      pay.status = "released";
      pay.updatedAt = new Date().toISOString();
    }

    const batch = this.batches.find((b) => b.id === order.batchId);
    const rest = this.restaurants.find((r) => r.id === order.restaurantId);
    const courier = order.courierId ? this.couriers.find((c) => c.id === order.courierId) : null;
    const foodValue = order.unitPriceUsd * order.quantity;
    const origValue = (batch?.originalPrice ?? order.unitPriceUsd * 2) * order.quantity;
    const restShare = Math.round(foodValue * (1 - (rest?.commissionRate ?? 0.12)) * 100) / 100;

    if (rest) rest.totalRecoveredUsd = Math.round((rest.totalRecoveredUsd + restShare) * 100) / 100;
    if (courier && order.fulfillmentMode === "student_delivery") {
      const payout = calculateBatchCourierEconomics(2, foodValue).courierPayout;
      courier.totalEarningsUsd = Math.round((courier.totalEarningsUsd + payout) * 100) / 100;
      courier.completedDeliveries += 1;
      if (courier.completedDeliveries >= 5 && courier.trustTier < 2) {
        courier.trustTier = 2;
        courier.maxBatchSize = 4;
      }
      this.impact.totalCourierEarningsUsd = Math.round((this.impact.totalCourierEarningsUsd + payout) * 100) / 100;
    }

    this.impact.totalMealsRescued += order.quantity;
    this.impact.totalFoodKgRescued = Math.round((this.impact.totalFoodKgRescued + (batch?.portionWeightKg ?? 0.45) * order.quantity) * 100) / 100;
    this.impact.totalCo2KgPrevented = Math.round((this.impact.totalCo2KgPrevented + (batch?.co2KgPerPortion ?? 1.15) * order.quantity) * 100) / 100;
    this.impact.totalStudentSavingsUsd = Math.round((this.impact.totalStudentSavingsUsd + Math.max(0, origValue - foodValue) + order.ecoDiscountUsd) * 100) / 100;
    this.impact.totalRestaurantRecoveredUsd = Math.round((this.impact.totalRestaurantRecoveredUsd + restShare) * 100) / 100;

    this.addAudit("HANDSHAKE_2_PIN_RELEASED", "order", order.id, `${order.orderCode} completed. Escrow released ($${restShare.toFixed(2)} to merchant).`);
    return order;
  }

  flagPinIssue(orderId: string) {
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) throw new Error("Order not found");
    order.pinIssueFlagged = true;
    order.status = "disputed";
    order.escrowStatus = "disputed_hold";
    this.disputes.unshift({
      id: `dsp-${Date.now()}`,
      orderId: order.id,
      orderCode: order.orderCode,
      targetRole: "student",
      category: "missing_pin",
      description: `Courier logged GPS + arrival photo; buyer did not share PIN. 30s Twilio Voice AI verification call triggered.`,
      trustWeightUsed: 1.0,
      collusionFlag: false,
      crossBuyerFreshYes: 0,
      crossBuyerFreshNo: 0,
      status: "investigating",
      appealState: "none",
      createdAt: new Date().toISOString(),
    });
    this.addAudit("PIN_ISSUE_ESCALATED", "order", order.id, `30-sec Twilio safety call queued for ${order.studentName}.`);
    return order;
  }

  acceptCourierBatch(courierId: string, orderId: string) {
    const courier = this.couriers.find((c) => c.id === courierId) ?? this.couriers[0];
    const access = isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd);
    if (!access.unlocked) throw new Error(access.reason);
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) throw new Error("Order not found");
    order.courierId = courier.id;
    order.courierName = courier.name;
    order.status = "courier_assigned";
    this.addAudit("COURIER_BATCH_ACCEPTED", "order", order.id, `${courier.name} accepted ${order.orderCode} via Voice AI.`);
    return order;
  }

  toggleCourierOnline(courierId: string) {
    const courier = this.couriers.find((c) => c.id === courierId);
    if (!courier) throw new Error("Courier not found");
    const access = isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd);
    if (!courier.isOnline && !access.unlocked) throw new Error(access.reason);
    courier.isOnline = !courier.isOnline;
    this.addAudit(
      "COURIER_STATUS_CHANGED",
      "courier",
      courier.id,
      `${courier.name} switched to ${courier.isOnline ? "ONLINE" : "OFFLINE"}.`
    );
    return courier;
  }

  signCourierAgreement(courierId: string) {
    const courier = this.couriers.find((c) => c.id === courierId);
    if (!courier) throw new Error("Courier not found");
    courier.agreementAcceptedAt = new Date().toISOString();
    const access = isAccountUnlocked(courier.suspendedUntil, courier.unpaidDebtUsd);
    if (access.unlocked) {
      courier.isOnline = true;
    }
    this.addAudit("COURIER_PLEDGE_SIGNED", "courier", courier.id, `${courier.name} signed the Digital Courier Agreement.`);
    return courier;
  }

  simulateCourierBreach(courierId: string, debtUsd = 4.5) {
    const courier = this.couriers.find((c) => c.id === courierId);
    if (!courier) throw new Error("Courier not found");
    courier.suspendedUntil = new Date(Date.now() + 180 * 86_400_000).toISOString();
    courier.unpaidDebtUsd = Math.max(0, Number(debtUsd.toFixed(2)));
    courier.isOnline = false;
    this.addAudit(
      "DUAL_LOCK_APPLIED",
      "courier",
      courier.id,
      `6-month suspension + $${courier.unpaidDebtUsd.toFixed(2)} meal debt applied to ${courier.name}.`
    );
    return courier;
  }

  payCourierDebt(courierId: string) {
    const courier = this.couriers.find((c) => c.id === courierId);
    if (!courier) throw new Error("Courier not found");
    const paid = courier.unpaidDebtUsd;
    courier.unpaidDebtUsd = 0;
    this.addAudit(
      "COURIER_DEBT_PAID",
      "courier",
      courier.id,
      `${courier.name} settled $${paid.toFixed(2)} debt. Account remains locked if 6-month timer is active.`
    );
    return courier;
  }

  resetCourierLock(courierId: string) {
    const courier = this.couriers.find((c) => c.id === courierId);
    if (!courier) throw new Error("Courier not found");
    courier.suspendedUntil = null;
    courier.unpaidDebtUsd = 0;
    courier.isOnline = true;
    this.addAudit("COURIER_LOCK_RESET", "courier", courier.id, `Demo lock cleared for ${courier.name}.`);
    return courier;
  }

  resolveDispute(disputeId: string, decision: "dismiss" | "approve_appeal" | "uphold") {
    const dispute = this.disputes.find((d) => d.id === disputeId);
    if (!dispute) throw new Error("Dispute not found");

    if (decision === "dismiss") {
      dispute.status = "dismissed";
      dispute.appealState = "rejected";
    } else if (decision === "approve_appeal") {
      dispute.status = "dismissed";
      dispute.appealState = "approved";
    } else {
      dispute.status = "upheld";
      dispute.appealState = "rejected";
    }

    const linkedOrder = this.orders.find((o) => o.id === dispute.orderId || o.orderCode === dispute.orderCode);
    if (linkedOrder) {
      const linkedPay = this.payments.find((p) => p.orderId === linkedOrder.id || p.orderCode === linkedOrder.orderCode);
      if (decision === "uphold") {
        linkedOrder.status = "refunded";
        linkedOrder.escrowStatus = "refunded";
        if (linkedPay) {
          linkedPay.status = "refunded";
          linkedPay.refundedAmountUsd = linkedPay.grossAmountUsd;
          linkedPay.updatedAt = new Date().toISOString();
        }
      } else {
        linkedOrder.status = "delivered";
        linkedOrder.escrowStatus = "released";
        if (linkedPay) {
          linkedPay.status = "released";
          linkedPay.updatedAt = new Date().toISOString();
        }
      }
    }

    this.addAudit(
      "DISPUTE_RESOLVED",
      "dispute",
      dispute.id,
      `${dispute.orderCode} resolved as ${decision} (status=${dispute.status}, appeal=${dispute.appealState}).`
    );
    return dispute;
  }

  updateRestaurantStatus(restaurantId: string, status: "verified" | "pending" | "suspended") {
    const rest = this.restaurants.find((r) => r.id === restaurantId);
    if (!rest) throw new Error("Restaurant not found");
    rest.verificationStatus = status;
    this.addAudit(
      "RESTAURANT_STATUS_UPDATED",
      "restaurant",
      rest.id,
      `${rest.name} verification status set to ${status.toUpperCase()}.`
    );
    return rest;
  }

  updateRestaurantCommission(restaurantId: string, rate: number) {
    const rest = this.restaurants.find((r) => r.id === restaurantId);
    if (!rest) throw new Error("Restaurant not found");
    const clamped = Math.max(0.05, Math.min(0.25, Math.round(rate * 100) / 100));
    rest.commissionRate = clamped;
    this.addAudit(
      "COMMISSION_UPDATED",
      "restaurant",
      rest.id,
      `${rest.name} commission updated to ${Math.round(clamped * 100)}%.`
    );
    return rest;
  }

  verifyStudentApplication(studentId: string, status: "verified" | "rejected") {
    const app = this.studentApplications.find((s) => s.id === studentId);
    if (!app) throw new Error("Student application not found");
    app.status = status;
    this.addAudit(
      "STUDENT_VERIFICATION_UPDATED",
      "student",
      app.id,
      `${app.fullName} (${app.studentIdCode}) marked as ${status.toUpperCase()}.`
    );
    return app;
  }

  refundOrder(orderId: string, reason = "Admin refund issued", amountUsd?: number) {
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) {
      throw new HttpError(404, "ORDER_NOT_FOUND", "Order not found.");
    }

    const payment = this.payments.find((p) => p.orderId === order.id || p.orderCode === order.orderCode);
    const gross = payment ? payment.grossAmountUsd : order.totalPaidUsd;
    const alreadyRefunded = payment ? payment.refundedAmountUsd : order.status === "refunded" ? gross : 0;
    const remaining = Math.round((gross - alreadyRefunded) * 100) / 100;

    if (remaining <= 0 || order.status === "refunded") {
      throw new HttpError(409, "ALREADY_REFUNDED", "Order is already fully refunded.");
    }

    let refundAmount = remaining;
    if (amountUsd !== undefined) {
      if (!Number.isFinite(amountUsd) || amountUsd <= 0) {
        throw new HttpError(400, "INVALID_REFUND_AMOUNT", "Refund amount must be greater than $0.00.");
      }
      const rounded = Math.round(amountUsd * 100) / 100;
      if (rounded > remaining) {
        throw new HttpError(
          400,
          "REFUND_EXCEEDS_BALANCE",
          `Refund amount $${rounded.toFixed(2)} exceeds remaining refundable balance $${remaining.toFixed(2)}.`
        );
      }
      refundAmount = rounded;
    }

    const newTotalRefunded = Math.round((alreadyRefunded + refundAmount) * 100) / 100;
    const isFullRefund = newTotalRefunded >= gross - 0.001;

    if (isFullRefund) {
      const wasDelivered = order.status === "delivered";
      order.status = "refunded";
      order.escrowStatus = "refunded";
      if (!wasDelivered) {
        const batch = this.batches.find((b) => b.id === order.batchId);
        if (batch) {
          batch.remainingQty = Math.min(batch.initialQty, batch.remainingQty + order.quantity);
          if (batch.status === "sold_out" && batch.remainingQty > 0) {
            batch.status = "active";
          }
        }
      }
    }

    if (payment) {
      payment.refundedAmountUsd = newTotalRefunded;
      if (isFullRefund) {
        payment.status = "refunded";
      }
      payment.updatedAt = new Date().toISOString();
    }

    void syncRefundToSupabase({
      orderCode: order.orderCode,
      amountUsd: refundAmount,
      reason,
    });

    this.addAudit(
      isFullRefund ? "ORDER_REFUNDED" : "ORDER_PARTIAL_REFUND",
      "order",
      order.id,
      `${order.orderCode} refunded $${refundAmount.toFixed(2)} (total refunded $${newTotalRefunded.toFixed(2)} / $${gross.toFixed(2)}; ${reason}).`
    );
    return order;
  }

  processGatewayWebhook(
    provider: "payme" | "click",
    payload: { orderCode: string; action: "confirm" | "cancel"; txId?: string; amountUsd?: number }
  ) {
    if (payload.amountUsd !== undefined && (!Number.isFinite(payload.amountUsd) || payload.amountUsd <= 0)) {
      throw new HttpError(400, "INVALID_AMOUNT", "Gateway amount must be positive.");
    }

    const txId =
      payload.txId ?? `${provider.toUpperCase()}-${Date.now().toString().slice(-6)}`;

    // Deduplicate repeated webhook deliveries cleanly
    const existingByTx = this.payments.find(
      (p) =>
        p.provider === provider &&
        p.providerTxId === txId &&
        ((payload.action === "confirm" && p.status !== "refunded") ||
          (payload.action === "cancel" && p.status === "refunded"))
    );
    if (existingByTx) {
      return {
        ok: true,
        idempotentReplay: true,
        provider,
        orderCode: existingByTx.orderCode,
        txId,
        payment: existingByTx,
      };
    }

    const order = this.orders.find(
      (o) => o.orderCode === payload.orderCode || o.id === payload.orderCode
    );
    let payment = this.payments.find(
      (p) => p.orderCode === payload.orderCode || (order && p.orderId === order.id)
    );

    if (!payment && order) {
      const rest = this.restaurants.find((r) => r.id === order.restaurantId);
      const commRate = rest?.commissionRate ?? 0.1;
      const foodNet = Math.max(0, order.unitPriceUsd * order.quantity - order.ecoDiscountUsd);
      const comm = Math.round(foodNet * commRate * 100) / 100;
      const nowIso = new Date().toISOString();
      payment = {
        id: `pay-${Date.now()}`,
        orderId: order.id,
        orderCode: order.orderCode,
        provider,
        providerTxId: txId,
        grossAmountUsd: order.totalPaidUsd,
        restaurantShareUsd: Math.round((foodNet - comm) * 100) / 100,
        platformCommissionUsd: comm,
        courierShareUsd: order.deliveryFeeUsd,
        refundedAmountUsd: 0,
        payoutBatchId: null,
        status: "held",
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.payments.unshift(payment);
    }

    if (payment) {
      payment.provider = provider;
      payment.providerTxId = txId;
      payment.updatedAt = new Date().toISOString();
      if (payload.action === "cancel") {
        payment.status = "refunded";
        payment.refundedAmountUsd = payment.grossAmountUsd;
        if (order) {
          order.status = "refunded";
          order.escrowStatus = "refunded";
        }
      } else if (payment.status !== "released") {
        payment.status = "held";
      }
    }

    this.addAudit(
      `${provider.toUpperCase()}_WEBHOOK_${payload.action.toUpperCase()}`,
      "payment",
      payment?.id ?? payload.orderCode,
      `Gateway ${provider} ${payload.action} for ${payload.orderCode} (tx=${txId}).`
    );

    return { ok: true, idempotentReplay: false, provider, orderCode: payload.orderCode, txId, payment };
  }

  executeSundayPayout() {
    const unsettled = this.payments.filter((p) => p.status !== "refunded" && !p.payoutBatchId);
    const totalNet = Math.round(
      unsettled.reduce((sum, p) => sum + p.restaurantShareUsd, 0) * 100
    ) / 100;

    if (unsettled.length === 0 || totalNet <= 0) {
      throw new HttpError(
        409,
        "NO_UNSETTLED_PAYOUT",
        "No unsettled restaurant balance pending for Sunday payout."
      );
    }

    const summary = this.getWeeklyPayouts();
    const batchId = `payout-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

    // Atomically lock payments to this batch so concurrent/repeat calls cannot double-pay
    for (const p of unsettled) {
      p.payoutBatchId = batchId;
      p.updatedAt = new Date().toISOString();
    }

    const batch: PayoutBatchRecord = {
      id: batchId,
      scheduledFor: summary.nextSundayIso,
      totalNetPayoutUsd: totalNet,
      restaurantCount: summary.rows.filter((r) => r.netPayoutUsd > 0).length,
      status: "executed",
      executedAt: new Date().toISOString(),
    };
    this.payoutHistory.unshift(batch);
    void syncPayoutToSupabase(batch);
    this.addAudit(
      "SUNDAY_PAYOUT_EXECUTED",
      "payout",
      batch.id,
      `Executed weekly payout batch: $${batch.totalNetPayoutUsd.toFixed(2)} across ${batch.restaurantCount} active restaurants (${unsettled.length} payments settled).`
    );
    return batch;
  }

  resetDemo() {
    this.hydrateFromSeed();
    this.addAudit("DEMO_RESET", "system", "demo", "Pilot state restored to fresh initial dataset.");
    return this.getSnapshot();
  }

  addVoiceLog(log: Omit<VoiceLogRecord, "id" | "createdAt">) {
    const entry: VoiceLogRecord = {
      ...log,
      id: `vl-${Date.now()}`,
      createdAt: new Date().toISOString(),
    };
    this.voiceLogs.unshift(entry);
    if (this.voiceLogs.length > 30) {
      this.voiceLogs.length = 30;
    }
    void syncVoiceLogToSupabase(entry);
    return entry;
  }
}

export const store = new LiveCampusStore();
