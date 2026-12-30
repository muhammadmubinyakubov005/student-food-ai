import { z } from "zod";
import { HttpError } from "../store.js";

export const storageTypeSchema = z.enum(["hot", "chilled", "bakery", "ambient"]);
export const fulfillmentModeSchema = z.enum(["self_pickup", "student_delivery"]);
export const paymentMethodSchema = z.enum(["card_p2p", "payme", "click", "demo_escrow"]);

export const orderLifecycleStatusSchema = z.enum([
  "pending_payment",
  "reserved",
  "confirmed",
  "batched_for_courier",
  "courier_assigned",
  "picked_up",
  "delivered",
  "cancelled",
  "expired",
  "disputed",
  "refunded",
]);

export const publishBatchSchema = z
  .object({
    restaurantId: z.string().trim().min(1).max(128).optional(),
    title: z.string().trim().min(2).max(160),
    quantity: z.coerce.number().int().min(1).max(200),
    originalPrice: z.coerce.number().positive().max(500),
    minPrice: z.coerce.number().positive().max(500).optional(),
    minutesUntilClose: z.coerce.number().int().min(10).max(720).default(90),
    storageType: storageTypeSchema.default("hot"),
    dietaryTags: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
    allergens: z.array(z.string().trim().min(1).max(40)).max(15).default([]),
    sourceChannel: z.enum(["voice_ai", "merchant_web"]).default("merchant_web"),
  })
  .refine(
    (data) => data.minPrice === undefined || data.minPrice <= data.originalPrice,
    { message: "minPrice cannot exceed originalPrice", path: ["minPrice"] }
  );

export const updateBatchSchema = z.object({
  title: z.string().trim().min(2).max(160).optional(),
  remainingQty: z.coerce.number().int().min(0).max(200).optional(),
  status: z.enum(["active", "sold_out", "expired", "paused_safety"]).optional(),
});

export const createOrderSchema = z.object({
  batchId: z.string().trim().min(1).max(128),
  quantity: z.coerce.number().int().min(1).max(2).default(1),
  studentName: z.string().trim().min(1).max(120).optional(),
  studentDorm: z.string().trim().min(1).max(160).optional(),
  fulfillmentMode: fulfillmentModeSchema.default("self_pickup"),
  bringOwnContainer: z.boolean().default(false),
  sourceChannel: z.enum(["web", "voice_ai"]).default("web"),
  paymentMethod: paymentMethodSchema.default("card_p2p"),
  paymentRef: z
    .string()
    .trim()
    .min(4, "To'lov cheki (paymentRef) kamida 4 belgidan iborat bo'lishi kerak.")
    .max(64, "To'lov cheki (paymentRef) 64 belgidan oshmasligi kerak.")
    .regex(
      /^[A-Za-z0-9._\-\s]+$/,
      "paymentRef faqat harf, raqam, bo'shliq, '.', '_' yoki '-' belgilaridan iborat bo'lishi mumkin."
    )
    .optional(),
  idempotencyKey: z.string().trim().min(4).max(128).optional(),
});

export const adminConfirmPaymentSchema = z.object({
  note: z.string().trim().max(240).optional(),
});

export const adminRejectPaymentSchema = z.object({
  reason: z
    .string()
    .trim()
    .min(2, "Rad etish sababi kamida 2 belgidan iborat bo'lishi kerak.")
    .max(240)
    .default("Payment not received or invalid reference"),
});

export const transitionOrderSchema = z.object({
  status: orderLifecycleStatusSchema,
  reason: z.string().trim().max(240).optional(),
});

export const pickupQrSchema = z.object({
  qrCode: z.string().trim().min(1, "Pickup QR kodi kiritilishi shart.").max(128),
});

export const deliverPinSchema = z.object({
  pin: z.string().trim().regex(/^\d{4}$/, "PIN 4 xonali raqam bo'lishi kerak."),
});

export const studentVerifyRequestSchema = z.object({
  universityName: z.string().trim().min(2).max(160),
  universityEmail: z.string().trim().email().max(160).optional(),
  studentIdCode: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, "Student ID faqat harf, raqam, '-', '_' yoki '.' bo'lishi mumkin."),
  dormName: z.string().trim().max(100).optional(),
  dormRoom: z.string().trim().max(100).optional(),
});

export const studentVerifyReviewSchema = z.object({
  status: z.enum(["verified", "rejected"]),
  note: z.string().trim().max(240).optional(),
});

export const disputeResolveSchema = z.object({
  decision: z.enum(["dismiss", "approve_appeal", "uphold"]),
  note: z.string().trim().max(300).optional(),
});

export const adminUpdateStudentIdSchema = z.object({
  studentIdCode: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, "Student ID faqat harf, raqam, '-', '_' yoki '.' bo'lishi mumkin."),
  note: z.string().trim().max(240).optional(),
});

export const courierBreachSchema = z.object({
  debtUsd: z.coerce.number().positive().max(1000).default(4.5),
  reason: z.string().trim().max(240).optional(),
});

export const refundOrderSchema = z.object({
  reason: z.string().trim().min(2).max(240).default("Admin refund issued"),
  amountUsd: z.coerce.number().positive().max(1000).optional(),
});

export const courierApplySchema = z.object({
  dateOfBirth: z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "dateOfBirth YYYY-MM-DD formatida bo'lishi kerak."),
  transportMode: z.enum(["walk", "bike"]).default("walk"),
  currentZone: z.string().trim().min(2).max(100).default("Main Campus"),
  legalEligibilityDeclared: z.literal(true),
  termsVersion: z.string().trim().min(1).max(32).default("v1"),
});

export const courierOnlineSchema = z.object({
  isOnline: z.boolean().optional(),
});

export const adminCourierReviewSchema = z
  .object({
    decision: z.enum(["approved", "rejected"]),
    ageVerified: z.boolean().optional(),
    note: z.string().trim().max(240).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.decision === "approved" && data.ageVerified !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ageVerified"],
        message: "Tasdiqlash uchun ageVerified === true bo'lishi majburiy.",
      });
    }
  });

export const adminCourierSuspendSchema = z.object({
  reason: z.string().trim().min(2).max(240),
  days: z.coerce.number().int().min(1).max(365).default(30),
  debtUsd: z.coerce.number().min(0).max(1000).default(0),
});

export const adminCourierReinstateSchema = z
  .object({
    note: z.string().trim().max(240).optional(),
    clearDebt: z.boolean().default(false),
  })
  .superRefine((data, ctx) => {
    if (data.clearDebt && (!data.note || data.note.trim().length < 3)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["note"],
        message: "clearDebt=true bo'lganda kamida 3 belgili izoh (note) majburiy.",
      });
    }
  });

export function parseWithZod<S extends z.ZodTypeAny>(
  schema: S,
  input: unknown
): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first?.path.length ? `${first.path.join(".")}: ` : "";
    throw new HttpError(400, "VALIDATION_ERROR", `${field}${first?.message ?? "Invalid input"}`);
  }
  return result.data as z.output<S>;
}
