import { calculateDynamicPrice, calculateBatchCourierEconomics, isAccountUnlocked } from "./pricing.js";

export type StorageType = "hot" | "chilled" | "bakery" | "ambient";
export type FulfillmentMode = "self_pickup" | "student_delivery";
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
  totalRecoveredUsd: number;
}

export interface FoodBatchRecord {
  id: string;
  restaurantId: string;
  title: string;
  storageType: StorageType;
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
  sourceChannel: "web" | "voice_ai";
  createdAt: string;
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

const now = Date.now();
const mins = (m: number) => new Date(now + m * 60_000).toISOString();

class LiveCampusStore {
  restaurants: RestaurantRecord[] = [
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
      totalRecoveredUsd: 295.4,
    },
  ];

  batches: FoodBatchRecord[] = [
    {
      id: "batch-1",
      restaurantId: "rest-1",
      title: "Evening Samarkand Plov + Achichuk",
      storageType: "hot",
      allergens: ["halal"],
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
      allergens: ["halal", "gluten"],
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
      allergens: ["halal", "gluten"],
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

  couriers: CourierRecord[] = [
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

  orders: OrderRecord[] = [
    {
      id: "ord-101",
      orderCode: "SF-101",
      batchId: "batch-1",
      batchTitle: "Evening Samarkand Plov + Achichuk",
      restaurantId: "rest-1",
      restaurantName: "Central Choyxona",
      studentName: "Azizbek Tursunov",
      studentDorm: "Dorm #3, Room 308",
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
      sourceChannel: "voice_ai",
      createdAt: mins(-12),
      pickedUpAt: null,
      deliveredAt: null,
    },
  ];

  disputes: DisputeRecord[] = [
    {
      id: "dsp-1",
      orderId: "ord-990",
      orderCode: "SF-099",
      targetRole: "restaurant",
      category: "food_quality",
      description: "Cluster alert: 4 new accounts from the same IP submitted 1-star ratings on Dorm Cafe Express; 7 independent buyers marked Fresh.",
      trustWeightUsed: 0.1,
      collusionFlag: true,
      crossBuyerFreshYes: 7,
      crossBuyerFreshNo: 1,
      status: "investigating",
      appealState: "under_review",
      createdAt: mins(-180),
    },
  ];

  voiceLogs: VoiceLogRecord[] = [
    {
      id: "vl-1",
      role: "restaurant",
      direction: "inbound",
      callerLabel: "Central Choyxona (+998901001001)",
      summary: "Published 12 portions of Samarkand Plov via Voice AI",
      toolCallName: "publish_surplus_batch",
      transcript: [
        { speaker: "caller", text: "We have 12 portions of Samarkand plov left, hot and halal, closing in 95 minutes." },
        { speaker: "tool", text: "publish_surplus_batch(title='Evening Samarkand Plov', qty=12, storage='hot', allergens=['halal'])" },
        { speaker: "ai", text: "Done! I priced it dynamically starting at $1.95 (57% off) with a $1.35 safety floor and published it live for verified students." },
      ],
      createdAt: mins(-30),
    },
  ];

  auditLogs: AuditLogRecord[] = [
    {
      id: "aud-1",
      action: "BATCH_PUBLISHED",
      entityType: "food_batch",
      entityId: "batch-1",
      detail: "Voice AI published 12x Evening Samarkand Plov with mandatory expiry & halal metadata.",
      createdAt: mins(-30),
    },
  ];

  impact = {
    totalMealsRescued: 312,
    totalFoodKgRescued: 146.4,
    totalCo2KgPrevented: 368.9,
    totalStudentSavingsUsd: 824.5,
    totalRestaurantRecoveredUsd: 1355.9,
    totalCourierEarningsUsd: 214.8,
  };

  private addAudit(action: string, entityType: string, entityId: string, detail: string) {
    this.auditLogs.unshift({
      id: `aud-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      action,
      entityType,
      entityId,
      detail,
      createdAt: new Date().toISOString(),
    });
  }

  getEnrichedBatches() {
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
      batches: this.getEnrichedBatches(),
      couriers: this.couriers.map((c) => ({
        ...c,
        access: isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd),
      })),
      orders: this.orders,
      disputes: this.disputes,
      voiceLogs: this.voiceLogs,
      auditLogs: this.auditLogs.slice(0, 20),
      impact: this.impact,
      onlineCourierCount: this.couriers.filter((c) => c.isOnline && isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd).unlocked).length,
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
    allergens?: string[];
    sourceChannel?: "voice_ai" | "merchant_web";
  }) {
    const rest = this.restaurants.find((r) => r.id === params.restaurantId) ?? this.restaurants[0];
    const orig = Math.max(1.5, params.originalPrice ?? 4.0);
    const min = Math.min(orig * 0.65, Math.max(0.8, params.minPrice ?? Number((orig * 0.3).toFixed(2))));
    const windowMin = Math.max(20, Math.min(240, params.minutesUntilClose ?? 90));
    const batch: FoodBatchRecord = {
      id: `batch-${Date.now()}`,
      restaurantId: rest.id,
      title: params.title,
      storageType: params.storageType ?? "hot",
      allergens: params.allergens?.length ? params.allergens : ["halal"],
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
    this.addAudit("BATCH_PUBLISHED", "food_batch", batch.id, `${batch.sourceChannel} added ${batch.initialQty}x ${batch.title}`);
    return this.getEnrichedBatches().find((b) => b.id === batch.id)!;
  }

  searchMeals(maxBudgetUsd = 5, query = "") {
    const q = query.trim().toLowerCase();
    return this.getEnrichedBatches()
      .filter((b) => b.status === "active" && b.remainingQty > 0 && b.currentPrice <= maxBudgetUsd)
      .filter((b) => !q || b.title.toLowerCase().includes(q) || b.restaurantName.toLowerCase().includes(q))
      .sort((a, b) => a.currentPrice - b.currentPrice);
  }

  createOrder(params: {
    batchId: string;
    quantity?: number;
    studentName?: string;
    studentDorm?: string;
    fulfillmentMode?: FulfillmentMode;
    bringOwnContainer?: boolean;
    sourceChannel?: "web" | "voice_ai";
  }) {
    const enriched = this.getEnrichedBatches().find((b) => b.id === params.batchId && b.remainingQty > 0);
    if (!enriched) throw new Error("Batch not found or sold out");

    const qty = Math.min(2, Math.max(1, params.quantity ?? 1));
    if (enriched.remainingQty < qty) throw new Error(`Only ${enriched.remainingQty} left in this batch`);

    const raw = this.batches.find((b) => b.id === enriched.id)!;
    raw.remainingQty -= qty;
    if (raw.remainingQty === 0) raw.status = "sold_out";

    const mode: FulfillmentMode = params.fulfillmentMode ?? "self_pickup";
    const ecoBonus = mode === "self_pickup" && params.bringOwnContainer;
    const subtotal = enriched.currentPrice * qty;
    const ecoDiscountUsd = ecoBonus ? Math.round(subtotal * 0.05 * 100) / 100 : 0;
    const activeCourier = this.couriers.find((c) => c.isOnline && isAccountUnlocked(c.suspendedUntil, c.unpaidDebtUsd).unlocked);
    const econ = calculateBatchCourierEconomics(2, subtotal);
    const deliveryFeeUsd = mode === "student_delivery" ? econ.buyerDeliveryFeePerOrder : 0;
    const totalPaidUsd = Math.round((subtotal - ecoDiscountUsd + deliveryFeeUsd) * 100) / 100;
    const pin = String(1000 + Math.floor(Math.random() * 9000));
    const codeNum = 100 + this.orders.length + 1;

    const order: OrderRecord = {
      id: `ord-${Date.now()}`,
      orderCode: `SF-${codeNum}`,
      batchId: enriched.id,
      batchTitle: enriched.title,
      restaurantId: enriched.restaurantId,
      restaurantName: enriched.restaurantName,
      studentName: params.studentName ?? "Verified Student",
      studentDorm: params.studentDorm ?? "Dorm #3, Room 210",
      quantity: qty,
      fulfillmentMode: mode,
      bringOwnContainer: Boolean(ecoBonus),
      unitPriceUsd: enriched.currentPrice,
      ecoDiscountUsd,
      deliveryFeeUsd,
      totalPaidUsd,
      pickupQrCode: `QR-${codeNum}-${pin.slice(0, 2)}`,
      deliveryPin: pin,
      courierId: mode === "student_delivery" && activeCourier ? activeCourier.id : null,
      courierName: mode === "student_delivery" && activeCourier ? activeCourier.name : null,
      status: mode === "student_delivery" ? (activeCourier ? "courier_assigned" : "batched_for_courier") : "reserved",
      escrowStatus: "held",
      pinIssueFlagged: false,
      sourceChannel: params.sourceChannel ?? "web",
      createdAt: new Date().toISOString(),
      pickedUpAt: null,
      deliveredAt: null,
    };

    this.orders.unshift(order);
    this.addAudit("ORDER_CREATED", "order", order.id, `${order.orderCode} (${mode}) held $${order.totalPaidUsd.toFixed(2)} in Escrow.`);
    return order;
  }

  confirmPickupQr(orderId: string) {
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) throw new Error("Order not found");
    order.status = "picked_up";
    order.pickedUpAt = new Date().toISOString();
    this.addAudit("HANDSHAKE_1_PICKUP_QR", "order", order.id, `Courier verified pickup QR ${order.pickupQrCode} at ${order.restaurantName}.`);
    return order;
  }

  verifyDeliveryPin(orderId: string, pin: string) {
    const order = this.orders.find((o) => o.id === orderId || o.orderCode === orderId);
    if (!order) throw new Error("Order not found");
    if (order.deliveryPin !== pin.trim()) {
      throw new Error("Invalid 4-digit Delivery PIN. Golden Rule: never hand over without matching PIN.");
    }

    order.status = "delivered";
    order.escrowStatus = "released";
    order.deliveredAt = new Date().toISOString();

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
    return courier;
  }

  addVoiceLog(log: Omit<VoiceLogRecord, "id" | "createdAt">) {
    const entry: VoiceLogRecord = {
      ...log,
      id: `vl-${Date.now()}`,
      createdAt: new Date().toISOString(),
    };
    this.voiceLogs.unshift(entry);
    return entry;
  }
}

export const store = new LiveCampusStore();
