export type RoleTab = "student" | "restaurant" | "courier" | "admin";
export type VoiceRole = "restaurant" | "student" | "courier" | "safety_check";
export type StorageType = "hot" | "chilled" | "bakery" | "ambient";

export interface Restaurant {
  id: string;
  name: string;
  category: string;
  campusZone: string;
  distanceKm: number;
  walkMinutes: number;
  freshnessScore: number;
  redStrikes: number;
  verifiedFresh: boolean;
  verificationStatus?: "verified" | "pending" | "suspended";
  commissionRate: number;
  totalRecoveredUsd: number;
}

export interface FoodBatch {
  id: string;
  restaurantId: string;
  restaurantName: string;
  title: string;
  storageType: StorageType;
  dietaryTags?: string[];
  allergens: string[];
  cookedAt: string;
  expiresAt: string;
  minutesLeft: number;
  totalWindowMinutes: number;
  originalPrice: number;
  minPrice: number;
  initialQty: number;
  remainingQty: number;
  distanceKm: number;
  walkMinutes: number;
  freshnessScore: number;
  verifiedFresh: boolean;
  sourceChannel: "voice_ai" | "merchant_web";
  status: "active" | "sold_out" | "expired" | "paused_safety";
}

export interface CourierProfile {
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
  agreementAccepted: boolean;
  rollingReserveUsd: number;
  totalEarningsUsd: number;
  suspendedUntil: string | null;
  unpaidDebtUsd: number;
}

export interface OrderItem {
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
  status:
    | "pending_payment"
    | "reserved"
    | "confirmed"
    | "batched_for_courier"
    | "courier_assigned"
    | "picked_up"
    | "delivered"
    | "disputed"
    | "refunded"
    | "cancelled"
    | "expired";
  escrowStatus: "held" | "released" | "refunded" | "disputed_hold";
  pinIssueFlagged: boolean;
  paymentMethod?: "card_p2p" | "payme" | "click" | "demo_escrow";
  paymentRef?: string | null;
  paymentDeadlineAt?: string | null;
  createdAt?: string;
  cancelDeadlineAt?: string;
  cancelledAt?: string | null;
}

export interface DisputeCase {
  id: string;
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
}

export interface VoiceTranscriptEntry {
  speaker: "caller" | "ai" | "tool";
  text: string;
}

export interface ImpactMetrics {
  totalMealsRescued: number;
  totalFoodKgRescued: number;
  totalCo2KgPrevented: number;
  totalStudentSavingsUsd: number;
  totalRestaurantRecoveredUsd: number;
  totalCourierEarningsUsd: number;
}

export interface VoiceLogItem {
  id: string;
  role: VoiceRole;
  direction: "inbound" | "outbound" | "browser_sandbox";
  callerLabel: string;
  summary: string;
  toolCallName?: string;
  transcript: VoiceTranscriptEntry[];
  createdAt: string;
}

export interface AuditLogItem {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  detail: string;
  createdAt: string;
}

export interface StudentApplication {
  id: string;
  fullName: string;
  university: string;
  universityEmail: string;
  studentIdCode: string;
  dormRoom: string;
  status: "verified" | "pending" | "rejected";
  createdAt: string;
}

export interface PaymentItem {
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
  status:
    | "pending_verification"
    | "held"
    | "succeeded"
    | "captured"
    | "settled"
    | "released"
    | "rejected"
    | "expired"
    | "cancelled"
    | "refunded";
  createdAt: string;
  updatedAt: string;
}

export interface ManualCardInfoResponse {
  configured: boolean;
  cardNumber: string;
  cardHolder: string;
  bankName: string;
  paymentDeadlineMinutes: number;
}

export interface RestaurantPayoutRow {
  restaurantId: string;
  restaurantName: string;
  commissionRate: number;
  ordersCount: number;
  grossUsd: number;
  commissionUsd: number;
  netPayoutUsd: number;
  totalRecoveredAllTimeUsd: number;
}

export interface PayoutBatchItem {
  id: string;
  scheduledFor: string;
  totalNetPayoutUsd: number;
  restaurantCount: number;
  status: "scheduled" | "executed";
  executedAt: string | null;
}

export interface WeeklyPayoutSummary {
  nextSundayIso: string;
  totalPendingNetUsd: number;
  rows: RestaurantPayoutRow[];
  history: PayoutBatchItem[];
}

export interface AuthUserProfile {
  id: string;
  email: string;
  fullName: string;
  role: RoleTab;
  source: "supabase" | "demo";
}
