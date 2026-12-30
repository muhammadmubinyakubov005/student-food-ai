import { HttpError } from "../store.js";

export type OrderLifecycleStatus =
  | "pending_payment"
  | "reserved"
  | "confirmed"
  | "batched_for_courier"
  | "courier_assigned"
  | "picked_up"
  | "delivered"
  | "cancelled"
  | "expired"
  | "disputed"
  | "refunded";

export const ALLOWED_ORDER_TRANSITIONS: Record<
  OrderLifecycleStatus,
  readonly OrderLifecycleStatus[]
> = {
  pending_payment: ["confirmed", "reserved", "cancelled", "expired"],
  reserved: [
    "confirmed",
    "batched_for_courier",
    "courier_assigned",
    "picked_up",
    "cancelled",
    "expired",
    "disputed",
  ],
  confirmed: [
    "batched_for_courier",
    "courier_assigned",
    "picked_up",
    "cancelled",
    "expired",
    "disputed",
  ],
  batched_for_courier: ["courier_assigned", "cancelled", "expired", "disputed"],
  courier_assigned: ["picked_up", "cancelled", "expired", "disputed"],
  picked_up: ["delivered", "disputed"],
  delivered: ["disputed", "refunded"],
  disputed: ["refunded", "delivered"],
  cancelled: [],
  expired: [],
  refunded: [],
};

export function isValidOrderTransition(
  from: string,
  to: string
): boolean {
  const allowed = ALLOWED_ORDER_TRANSITIONS[from as OrderLifecycleStatus];
  if (!allowed) return false;
  return allowed.includes(to as OrderLifecycleStatus);
}

export function assertValidOrderTransition(from: string, to: string): void {
  if (!isValidOrderTransition(from, to)) {
    throw new HttpError(
      409,
      "INVALID_STATUS_TRANSITION",
      `Buyurtma holatini '${from}' dan '${to}' ga o'tkazib bo'lmaydi.`
    );
  }
}
