export const STUDENT_DELIVERY_FEE_USD = 0.45;

export interface DynamicPriceResult {
  currentPrice: number;
  discountPercent: number;
  tierLabel: "Early Rescue" | "Evening Drop" | "Flash Clearance";
}

export function calculateDynamicPrice(
  originalPrice: number,
  minPrice: number,
  totalWindowMinutes: number,
  minutesLeft: number,
  initialQty: number,
  remainingQty: number,
  alpha = 0.85,
  gamma = 0.25
): DynamicPriceResult {
  const safeFloor = Math.min(minPrice, originalPrice);
  const safeWindow = Math.max(totalWindowMinutes, 1);
  const timeRatio = Math.max(0, Math.min(1, minutesLeft / safeWindow));
  const qtyRatio = initialQty > 0 ? Math.max(0, Math.min(1, remainingQty / initialQty)) : 0;

  const raw =
    safeFloor +
    (originalPrice - safeFloor) *
      Math.pow(timeRatio, alpha) *
      (1 - gamma * qtyRatio);

  const clamped = Math.max(safeFloor, Math.min(originalPrice, raw));
  const currentPrice = Math.round(clamped * 100) / 100;
  const discountPercent =
    originalPrice > 0 ? Math.round(((originalPrice - currentPrice) / originalPrice) * 100) : 0;

  let tierLabel: DynamicPriceResult["tierLabel"] = "Early Rescue";
  if (discountPercent >= 62 || minutesLeft <= 30) tierLabel = "Flash Clearance";
  else if (discountPercent >= 45 || minutesLeft <= 65) tierLabel = "Evening Drop";

  return { currentPrice, discountPercent, tierLabel };
}

export function calculateOrderTotals(
  unitPriceUsd: number,
  quantity: number,
  mode: "self_pickup" | "student_delivery",
  bringOwnContainer: boolean
) {
  const ecoBonus = mode === "self_pickup" && bringOwnContainer;
  const subtotalUsd = Math.round(unitPriceUsd * quantity * 100) / 100;
  const ecoDiscountUsd = ecoBonus ? Math.round(subtotalUsd * 0.05 * 100) / 100 : 0;
  const deliveryFeeUsd = mode === "student_delivery" ? STUDENT_DELIVERY_FEE_USD : 0;
  const totalUsd = Math.round((subtotalUsd - ecoDiscountUsd + deliveryFeeUsd) * 100) / 100;
  return { ecoBonus, subtotalUsd, ecoDiscountUsd, deliveryFeeUsd, totalUsd };
}

export function isAccountUnlocked(suspendedUntil: string | null, unpaidDebtUsd: number): boolean {
  const debtClear = unpaidDebtUsd <= 0;
  const expired = !suspendedUntil || Date.now() >= new Date(suspendedUntil).getTime();
  return debtClear && expired;
}
