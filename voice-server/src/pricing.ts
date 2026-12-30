// ============================================================================
// Economic Engine: Dynamic Decay Pricing, Dorm Batching & Dual-Unlock Rule
// ============================================================================

export interface DynamicPriceInput {
  originalPrice: number;
  minPrice: number;
  totalWindowMinutes: number;
  minutesLeft: number;
  initialQty: number;
  remainingQty: number;
  alpha?: number; // time decay exponent
  gamma?: number; // inventory pressure factor
}

export interface DynamicPriceResult {
  currentPrice: number;
  discountPercent: number;
  tierLabel: "Early Rescue" | "Evening Drop" | "Flash Clearance";
  savingsUsd: number;
}

/**
 * Computes surplus meal price using time-decay & excess-inventory elasticity:
 *   P(t) = P_min + (P_0 - P_min) * (t_left / T)^alpha * (1 - gamma * (Q_rem / Q_0))
 * Always clamped safely within [minPrice, originalPrice] so container costs are covered.
 */
export function calculateDynamicPrice(input: DynamicPriceInput): DynamicPriceResult {
  const {
    originalPrice,
    minPrice,
    totalWindowMinutes,
    minutesLeft,
    initialQty,
    remainingQty,
    alpha = 0.85,
    gamma = 0.25,
  } = input;

  const safeFloor = Math.min(minPrice, originalPrice);
  const safeWindow = Math.max(totalWindowMinutes, 1);
  const timeRatio = Math.max(0, Math.min(1, minutesLeft / safeWindow));
  const qtyRatio = initialQty > 0 ? Math.max(0, Math.min(1, remainingQty / initialQty)) : 0;

  const rawPrice =
    safeFloor +
    (originalPrice - safeFloor) *
      Math.pow(timeRatio, alpha) *
      (1 - gamma * qtyRatio);

  const clamped = Math.max(safeFloor, Math.min(originalPrice, rawPrice));
  const currentPrice = Math.round(clamped * 100) / 100;
  const discountPercent =
    originalPrice > 0
      ? Math.round(((originalPrice - currentPrice) / originalPrice) * 100)
      : 0;

  let tierLabel: DynamicPriceResult["tierLabel"] = "Early Rescue";
  if (discountPercent >= 62 || minutesLeft <= 30) {
    tierLabel = "Flash Clearance";
  } else if (discountPercent >= 45 || minutesLeft <= 65) {
    tierLabel = "Evening Drop";
  }

  return {
    currentPrice,
    discountPercent,
    tierLabel,
    savingsUsd: Math.round((originalPrice - currentPrice) * 100) / 100,
  };
}

export interface BatchEconomics {
  orderCount: number;
  buyerDeliveryFeePerOrder: number;
  totalDeliveryPool: number;
  courierPayout: number;
  platformServiceFee: number;
  commissionFromRestaurant: number;
}

export const STUDENT_DELIVERY_FEE_USD = 0.45;

/**
 * Dorm Batching Economics: 1 student runner delivers 2-4 orders to the same dorm
 * on foot/bike after evening lectures (zero fuel cost).
 */
export function calculateBatchCourierEconomics(
  orderCount: number,
  totalFoodValue: number,
  restaurantCommissionRate = 0.12
): BatchEconomics {
  const safeCount = Math.max(1, orderCount);
  const buyerDeliveryFeePerOrder = STUDENT_DELIVERY_FEE_USD;
  const totalDeliveryPool = Math.round(buyerDeliveryFeePerOrder * safeCount * 100) / 100;
  const courierBonus = safeCount >= 3 ? 0.75 : safeCount === 2 ? 0.4 : 0.15;
  const courierPayout = Math.round((totalDeliveryPool + courierBonus) * 100) / 100;
  const commissionFromRestaurant = Math.round(totalFoodValue * restaurantCommissionRate * 100) / 100;
  const platformServiceFee = Math.round(Math.max(0, commissionFromRestaurant - courierBonus) * 100) / 100;

  return {
    orderCount: safeCount,
    buyerDeliveryFeePerOrder,
    totalDeliveryPool,
    courierPayout,
    platformServiceFee,
    commissionFromRestaurant,
  };
}

/**
 * Dual-condition unlock rule:
 * Account unlocks ONLY when BOTH 6-month suspension expired AND unpaidDebt === 0.
 */
export function isAccountUnlocked(
  suspendedUntil: string | null | undefined,
  unpaidDebt: number
): { unlocked: boolean; reason: string } {
  const debtClear = unpaidDebt <= 0;
  const suspensionExpired = !suspendedUntil || Date.now() >= new Date(suspendedUntil).getTime();

  if (debtClear && suspensionExpired) {
    return { unlocked: true, reason: "Account active and in good standing." };
  }
  if (!debtClear && !suspensionExpired) {
    return {
      unlocked: false,
      reason: `Locked until ${new Date(suspendedUntil!).toISOString().slice(0, 10)} AND unpaid debt $${unpaidDebt.toFixed(2)} must be settled.`,
    };
  }
  if (!debtClear) {
    return {
      unlocked: false,
      reason: `Suspension expired, but account stays locked until unpaid debt $${unpaidDebt.toFixed(2)} is paid.`,
    };
  }
  return {
    unlocked: false,
    reason: `Account suspended until ${new Date(suspendedUntil!).toISOString().slice(0, 10)}.`,
  };
}
