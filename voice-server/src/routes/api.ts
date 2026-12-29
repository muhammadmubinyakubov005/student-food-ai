import { Router } from "express";
import { config, getCorsOrigins, getManualCardConfig, getPaymentSecrets, isProductionEnv, isTwilioSignatureEnforced } from "../config.js";
import { HttpError, store } from "../store.js";
import { isPgConfigured } from "../db/pool.js";
import { pgRepo } from "../db/repository.js";
import {
  adminConfirmPaymentSchema,
  adminCourierReinstateSchema,
  adminCourierReviewSchema,
  adminCourierSuspendSchema,
  adminRejectPaymentSchema,
  adminUpdateStudentIdSchema,
  courierApplySchema,
  courierBreachSchema,
  courierOnlineSchema,
  createOrderSchema,
  deliverPinSchema,
  disputeResolveSchema,
  parseWithZod,
  pickupQrSchema,
  publishBatchSchema,
  studentVerifyRequestSchema,
  studentVerifyReviewSchema,
  transitionOrderSchema,
  updateBatchSchema,
} from "../db/schemas.js";
import {
  runVoiceTurn,
  synthesizeVoiceAudio,
  transcribeAudioBuffer,
  VoiceLang,
  VoiceRole,
} from "../geminiTools.js";
import {
  AuthActor,
  AuthProviderUnavailableError,
  createRateLimiter,
  issueDashboardWsTicket,
  requireAdminAuth,
  requireAuth,
  requireRoles,
  resolveActorFromRequest,
  WsTicketCapacityError,
} from "../middleware/security.js";
import { getSupabasePersistenceStatus } from "../supabaseSync.js";

async function snapshotFor(actor: AuthActor) {
  return isPgConfigured()
    ? pgRepo.getSnapshotForActor(actor)
    : store.getSnapshotForActor(actor);
}

function sendError(res: import("express").Response, err: unknown, fallback: string) {
  if (err instanceof AuthProviderUnavailableError || err instanceof WsTicketCapacityError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  if (err instanceof HttpError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code });
    return;
  }
  // Never leak raw internal DB/driver error messages or secrets to HTTP callers
  res.status(500).json({ error: fallback, code: "INTERNAL_ERROR" });
}

export interface WsTicketRateLimitConfig {
  windowMs?: number;
  ipMax?: number;
  userMax?: number;
}

export function createApiRouter(
  broadcastState: () => void,
  options?: {
    disablePinRateLimit?: boolean;
    wsTicketRateLimit?: WsTicketRateLimitConfig;
  }
): Router {
  const router = Router();
  const noopLimiter = (_req: unknown, _res: unknown, next: () => void) => next();
  const wsTicketWindowMs = options?.wsTicketRateLimit?.windowMs ?? 60_000;
  const wsTicketIpMax = options?.wsTicketRateLimit?.ipMax ?? 30;
  const wsTicketUserMax = options?.wsTicketRateLimit?.userMax ?? 15;
  const wsTicketIpLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({
        windowMs: wsTicketWindowMs,
        max: wsTicketIpMax,
        keyPrefix: "ws-ticket-ip",
        keyByUser: false,
      });
  const wsTicketUserLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({
        windowMs: wsTicketWindowMs,
        max: wsTicketUserMax,
        keyPrefix: "ws-ticket-user",
        keyByUser: true,
      });
  const pinRateLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({ windowMs: 5 * 60_000, max: 15, keyPrefix: "pin", keyByUser: true });
  const courierApplyLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({ windowMs: 15 * 60_000, max: 10, keyPrefix: "courier-apply", keyByUser: true });
  const courierAcceptLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: "courier-accept", keyByUser: true });
  const courierSelfWriteLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: "courier-self-write", keyByUser: true });
  const adminCourierWriteLimiter = options?.disablePinRateLimit
    ? noopLimiter
    : createRateLimiter({ windowMs: 60_000, max: 30, keyPrefix: "admin-courier-write", keyByUser: true });

  router.get("/health", (_req, res) => {
    const paySecrets = getPaymentSecrets();
    res.json({
      ok: true,
      service: "student-food-ai-voice-server",
      model: config.geminiModel,
      ttsModel: config.geminiTtsModel,
      ttsVoice: config.geminiTtsVoice,
      twilioConfigured: config.twilio.isConfigured,
      supabaseConfigured: config.supabase.isConfigured,
      postgresConfigured: isPgConfigured(),
      persistenceMode: isPgConfigured()
        ? "postgresql_primary"
        : config.supabase.isConfigured
        ? "supabase_postgres"
        : "in_memory_demo",
      security: {
        rateLimitEnabled: true,
        strictRbac: true,
        corsAllowlistCount: getCorsOrigins().length,
        twilioSignatureEnforced: isTwilioSignatureEnforced(),
      },
      payments: {
        paymeWebhookReady: true,
        paymeEnforceAuth: paySecrets.enforcePayme,
        clickWebhookReady: true,
        clickEnforceSignature: paySecrets.enforceClick,
      },
    });
  });

  // Authoritative server-side role & profile lookup (reads public.users.role)
  router.get("/api/auth/me", requireAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const capabilities = isPgConfigured()
      ? await pgRepo.getAuthCapabilities(actor)
      : {
          studentVerificationState: "not_submitted" as const,
          canOrder: actor.isActive && ["student", "courier", "admin"].includes(actor.role),
          courierStatus: "not_applied" as const,
          canApplyAsCourier: false,
          canDeliver: actor.isActive && actor.role === "courier",
        };
    res.json({
      authenticated: true,
      authUserId: actor.authUserId,
      userId: actor.userId ?? null,
      email: actor.email ?? "",
      fullName: actor.fullName ?? "",
      role: actor.role,
      isActive: actor.isActive,
      capabilities,
    });
  });

  // Single-use, short-lived (30s) opaque WebSocket ticket (prevents raw JWT in URL query strings)
  // Order: pre-auth IP rate limit -> requireAuth -> dedicated per-user ws-ticket rate limit
  router.post(
    "/api/auth/ws-ticket",
    wsTicketIpLimiter,
    requireAuth,
    wsTicketUserLimiter,
    async (req, res) => {
      try {
        const actor = await resolveActorFromRequest(req);
        const issued = issueDashboardWsTicket(actor);
        res.status(201).json(issued);
      } catch (err) {
        sendError(res, err, "Could not issue WebSocket ticket");
      }
    }
  );

  router.get("/api/admin/persistence-status", requireAdminAuth, async (_req, res) => {
    const status = await getSupabasePersistenceStatus();
    res.json(status);
  });

  router.get("/api/admin/audit-logs", requireAdminAuth, async (req, res) => {
    try {
      const limit = Number(req.query.limit ?? 50);
      if (isPgConfigured()) {
        const logs = await pgRepo.getAuditLogs(Number.isFinite(limit) ? limit : 50);
        res.json({ auditLogs: logs });
        return;
      }
      res.json({ auditLogs: store.auditLogs.slice(0, 50) });
    } catch (err) {
      sendError(res, err, "Could not fetch audit logs");
    }
  });

  // Scoped snapshot: unauthenticated callers receive ONLY public catalog data
  router.get("/api/state", async (req, res) => {
    try {
      const actor = await resolveActorFromRequest(req);
      const snapshot = await snapshotFor(actor);
      res.json(snapshot);
    } catch (err) {
      sendError(res, err, "Could not load state");
    }
  });

  // --------------------------------------------------------------------------
  // STUDENT MANUAL VERIFICATION ENDPOINTS (P1)
  // --------------------------------------------------------------------------
  router.get("/api/students/me", requireAuth, async (req, res) => {
    try {
      const actor = await resolveActorFromRequest(req);
      if (!isPgConfigured()) {
        res.json({ student: null, mode: "in_memory" });
        return;
      }
      const student = await pgRepo.getMyStudentProfile(actor);
      res.json({ student });
    } catch (err) {
      sendError(res, err, "Could not fetch student profile");
    }
  });

  router.post("/api/students/verify-request", requireAuth, async (req, res) => {
    try {
      const actor = await resolveActorFromRequest(req);
      const parsed = parseWithZod(studentVerifyRequestSchema, req.body);
      if (!isPgConfigured()) {
        res.status(503).json({
          error: "Student verification requires PostgreSQL (DATABASE_URL).",
          code: "DB_REQUIRED",
        });
        return;
      }
      const student = await pgRepo.submitStudentVerification(actor, parsed);
      broadcastState();
      res.status(201).json({ student });
    } catch (err) {
      sendError(res, err, "Could not submit verification request");
    }
  });

  // --------------------------------------------------------------------------
  // RESTAURANT BATCHES (Ownership enforced)
  // --------------------------------------------------------------------------
  router.post("/api/batches", requireRoles("restaurant", "admin"), async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      if (isPgConfigured()) {
        const parsed = parseWithZod(publishBatchSchema, req.body);
        const batch = await pgRepo.publishBatch(actor, parsed);
        broadcastState();
        res.status(201).json({ ...batch, state: await snapshotFor(actor) });
        return;
      }
      const batch = store.publishBatch({
        restaurantId: req.body.restaurantId,
        title: String(req.body.title ?? "Evening Meal"),
        quantity: Number(req.body.quantity ?? 6),
        originalPrice: Number(req.body.originalPrice ?? 4.0),
        minPrice: req.body.minPrice ? Number(req.body.minPrice) : undefined,
        minutesUntilClose: Number(req.body.minutesUntilClose ?? 90),
        storageType: req.body.storageType ?? "hot",
        dietaryTags: Array.isArray(req.body.dietaryTags) ? req.body.dietaryTags : [],
        allergens: Array.isArray(req.body.allergens) ? req.body.allergens : [],
        sourceChannel: req.body.sourceChannel ?? "merchant_web",
      });
      broadcastState();
      res.status(201).json({ ...batch, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Failed to publish batch");
    }
  });

  router.patch("/api/batches/:id", requireRoles("restaurant", "admin"), async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const batchId = String(req.params.id ?? "");
      if (!isPgConfigured()) {
        res.status(503).json({ error: "PostgreSQL required for batch updates.", code: "DB_REQUIRED" });
        return;
      }
      const patch = parseWithZod(updateBatchSchema, req.body);
      const batch = await pgRepo.updateBatch(actor, batchId, patch);
      broadcastState();
      res.json({ ...batch, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Failed to update batch");
    }
  });

  // --------------------------------------------------------------------------
  // ORDERS (ACID, Verified Student, Idempotency, Lifecycle, Ownership)
  // --------------------------------------------------------------------------
  router.get(
    "/api/orders/customer",
    requireRoles("student", "courier", "admin"),
    async (req, res) => {
      try {
        const actor = await resolveActorFromRequest(req);
        if (!isPgConfigured()) {
          res.status(503).json({ error: "PostgreSQL required.", code: "DB_REQUIRED" });
          return;
        }
        const orders = await pgRepo.getCustomerOrders(actor);
        res.json({ orders });
      } catch (err) {
        sendError(res, err, "Could not fetch customer orders");
      }
    }
  );

  router.get(
    "/api/orders/courier/available",
    requireRoles("student", "courier"),
    async (req, res) => {
      try {
        const actor = await resolveActorFromRequest(req);
        if (!isPgConfigured()) {
          res.status(503).json({ error: "PostgreSQL required.", code: "DB_REQUIRED" });
          return;
        }
        const result = await pgRepo.getCourierAvailableDeliveries(actor);
        res.json(result);
      } catch (err) {
        sendError(res, err, "Could not fetch available deliveries");
      }
    }
  );

  router.get(
    "/api/orders/courier/assigned",
    requireRoles("student", "courier"),
    async (req, res) => {
      try {
        const actor = await resolveActorFromRequest(req);
        if (!isPgConfigured()) {
          res.status(503).json({ error: "PostgreSQL required.", code: "DB_REQUIRED" });
          return;
        }
        const orders = await pgRepo.getCourierAssignedDeliveries(actor);
        res.json({ orders });
      } catch (err) {
        sendError(res, err, "Could not fetch assigned deliveries");
      }
    }
  );

  router.post("/api/orders", requireRoles("student", "courier", "admin"), async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const headerIdem = String(req.headers["idempotency-key"] ?? "").trim();
      if (isPgConfigured()) {
        const parsed = parseWithZod(createOrderSchema, {
          ...req.body,
          idempotencyKey: req.body?.idempotencyKey ?? (headerIdem || undefined),
        });
        const order = await pgRepo.createOrder(actor, parsed);
        broadcastState();
        res.status(order.idempotentReplay ? 200 : 201).json({
          ...order,
          state: await snapshotFor(actor),
        });
        return;
      }

      const order = store.createOrder({
        batchId: String(req.body?.batchId ?? ""),
        quantity: req.body?.quantity !== undefined ? Number(req.body.quantity) : 1,
        studentName: String(req.body?.studentName ?? actor.fullName ?? "Verified Student"),
        studentDorm: String(req.body?.studentDorm ?? "Dorm #3, Room 210"),
        studentAuthUserId: actor.authUserId ?? null,
        fulfillmentMode:
          req.body?.fulfillmentMode === "student_delivery" ? "student_delivery" : "self_pickup",
        bringOwnContainer: Boolean(req.body?.bringOwnContainer),
        sourceChannel: req.body?.sourceChannel === "voice_ai" ? "voice_ai" : "web",
        paymentMethod: req.body?.paymentMethod,
        paymentRef: req.body?.paymentRef,
      });
      broadcastState();
      res.status(201).json({ ...order, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Failed to create order");
    }
  });

  router.post(
    "/api/orders/:id/accept",
    requireRoles("courier", "student", "admin"),
    courierAcceptLimiter,
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const orderId = String(req.params.id ?? "");
        if (isPgConfigured()) {
          const accepted = await pgRepo.acceptOrderAsCourier(actor, orderId);
          broadcastState();
          res.json({ ...accepted, state: await snapshotFor(actor) });
          return;
        }
        const assigned = store.acceptCourierBatch("cour-1", orderId);
        broadcastState();
        res.json({ ...assigned, deliveryPin: "", pickupQrCode: "", state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not accept order");
      }
    }
  );

  router.post("/api/orders/:id/transition", requireAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const orderId = String(req.params.id ?? "");
      if (!isPgConfigured()) {
        res.status(503).json({ error: "PostgreSQL required for order transitions.", code: "DB_REQUIRED" });
        return;
      }
      const parsed = parseWithZod(transitionOrderSchema, req.body);
      const updated = await pgRepo.transitionOrder(actor, orderId, parsed.status, parsed.reason);
      broadcastState();
      res.json({ ...updated, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not transition order");
    }
  });

  router.post(
    "/api/orders/:id/cancel",
    requireRoles("student", "courier", "admin"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const orderId = String(req.params.id ?? "");
        const order = isPgConfigured()
          ? await pgRepo.cancelOrder(actor, orderId)
          : store.cancelOrder(orderId, actor);
        broadcastState();
        res.json({ ...order, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Cancel failed");
      }
    }
  );

  router.post(
    "/api/orders/:id/pickup",
    requireRoles("courier", "student", "restaurant", "admin"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const orderId = String(req.params.id ?? "");
        if (isPgConfigured()) {
          const parsed = parseWithZod(pickupQrSchema, req.body);
          const order = await pgRepo.confirmPickupQr(actor, orderId, parsed.qrCode);
          broadcastState();
          res.json({ ...order, state: await snapshotFor(actor) });
          return;
        }
        const qrCode = String(req.body?.qrCode ?? "");
        const order = store.confirmPickupQr(orderId, qrCode);
        broadcastState();
        res.json({
          ...order,
          deliveryPin: actor.role === "admin" ? "****" : "",
          state: await snapshotFor(actor),
        });
      } catch (err) {
        sendError(res, err, "Pickup QR failed");
      }
    }
  );

  router.post(
    "/api/orders/:id/deliver",
    requireRoles("courier", "student", "admin"),
    pinRateLimiter,
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const orderId = String(req.params.id ?? "");
        if (isPgConfigured()) {
          const parsed = parseWithZod(deliverPinSchema, req.body);
          const order = await pgRepo.verifyDeliveryPin(actor, orderId, parsed.pin);
          broadcastState();
          res.json({ ...order, state: await snapshotFor(actor) });
          return;
        }
        const order = store.verifyDeliveryPin(orderId, String(req.body?.pin ?? ""));
        broadcastState();
        res.json({
          ...order,
          deliveryPin: "",
          state: await snapshotFor(actor),
        });
      } catch (err) {
        sendError(res, err, "Delivery PIN failed");
      }
    }
  );

  router.post(
    "/api/orders/:id/pin-issue",
    requireRoles("courier", "student", "admin"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const orderId = String(req.params.id ?? "");
        if (isPgConfigured()) {
          const order = await pgRepo.transitionOrder(
            actor,
            orderId,
            "disputed",
            String(req.body?.reason ?? "Missing buyer PIN at delivery")
          );
          broadcastState();
          res.json({ ...order, deliveryPin: "", state: await snapshotFor(actor) });
          return;
        }
        const order = store.flagPinIssue(orderId);
        broadcastState();
        res.json({ ...order, deliveryPin: "", state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "PIN issue escalation failed");
      }
    }
  );

  // --------------------------------------------------------------------------
  // COURIERS (Application, Ownership & Approved-Only Online Controls)
  // --------------------------------------------------------------------------
  router.get(
    "/api/couriers/me",
    requireRoles("courier", "student", "admin"),
    async (req, res) => {
      try {
        const actor = await resolveActorFromRequest(req);
        if (!isPgConfigured()) {
          res.json({
            status: "not_applied",
            eligibleToApply: false,
            requirements: { verifiedStudentRequired: true, minAgeYears: 18, legalDeclarationRequired: true },
            courier: null,
            mode: "in_memory",
          });
          return;
        }
        const result = await pgRepo.getMyCourierState(actor);
        res.json(result);
      } catch (err) {
        sendError(res, err, "Could not fetch courier profile");
      }
    }
  );

  router.post(
    "/api/couriers/apply",
    requireRoles("student", "courier"),
    courierApplyLimiter,
    async (req, res) => {
      try {
        const actor = await resolveActorFromRequest(req);
        if (!isPgConfigured()) {
          res.status(503).json({ error: "PostgreSQL required for courier applications.", code: "DB_REQUIRED" });
          return;
        }
        const parsed = parseWithZod(courierApplySchema, req.body);
        const courier = await pgRepo.applyAsCourier(actor, parsed);
        broadcastState();
        res.status(201).json({ status: courier.courierStatus, courier });
      } catch (err) {
        sendError(res, err, "Could not submit courier application");
      }
    }
  );

  router.post(
    "/api/couriers/me/online",
    requireRoles("courier", "student", "admin"),
    courierSelfWriteLimiter,
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        if (!isPgConfigured()) {
          res.status(503).json({ error: "PostgreSQL required.", code: "DB_REQUIRED" });
          return;
        }
        const parsed = parseWithZod(courierOnlineSchema, req.body ?? {});
        const courier = await pgRepo.setMyCourierOnline(actor, parsed.isOnline);
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not update courier online status");
      }
    }
  );

  router.post(
    "/api/couriers/:id/toggle",
    requireRoles("courier", "student", "admin"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const courierId = String(req.params.id ?? "");
        const explicitOnline =
          typeof req.body?.isOnline === "boolean" ? Boolean(req.body.isOnline) : undefined;
        const courier = isPgConfigured()
          ? await pgRepo.toggleCourierOnline(actor, courierId, explicitOnline)
          : store.toggleCourierOnline(courierId);
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not toggle courier status");
      }
    }
  );

  router.post(
    "/api/couriers/me/agreement",
    requireRoles("courier", "student"),
    courierSelfWriteLimiter,
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        if (!isPgConfigured()) {
          res.status(503).json({ error: "PostgreSQL required for courier agreement.", code: "DB_REQUIRED" });
          return;
        }
        const courier = await pgRepo.signMyCourierAgreement(actor);
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not sign courier agreement");
      }
    }
  );

  router.post(
    "/api/couriers/:id/agreement",
    requireRoles("courier", "student"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const courierId = String(req.params.id ?? "");
        const courier = isPgConfigured()
          ? await pgRepo.signCourierAgreement(actor, courierId)
          : store.signCourierAgreement(courierId);
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not sign courier agreement");
      }
    }
  );

  router.post("/api/couriers/:id/breach", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const courierId = String(req.params.id ?? "");
      if (isPgConfigured()) {
        const parsed = parseWithZod(courierBreachSchema, req.body ?? {});
        const courier = await pgRepo.simulateCourierBreach(
          actor,
          courierId,
          parsed.debtUsd,
          parsed.reason
        );
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      const debtUsd = Number(req.body?.debtUsd ?? 4.5);
      const courier = store.simulateCourierBreach(courierId, Number.isFinite(debtUsd) ? debtUsd : 4.5);
      broadcastState();
      res.json({ ...courier, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not simulate courier breach");
    }
  });

  router.post("/api/couriers/:id/pay-debt", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const courierId = String(req.params.id ?? "");
      if (isPgConfigured()) {
        const courier = await pgRepo.payCourierDebt(actor, courierId);
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      const courier = store.payCourierDebt(courierId);
      broadcastState();
      res.json({ ...courier, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not settle courier debt");
    }
  });

  router.post("/api/couriers/:id/reset-lock", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const courierId = String(req.params.id ?? "");
      if (isPgConfigured()) {
        const courier = await pgRepo.resetCourierLock(actor, courierId);
        broadcastState();
        res.json({ ...courier, state: await snapshotFor(actor) });
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      const courier = store.resetCourierLock(courierId);
      broadcastState();
      res.json({ ...courier, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not reset courier lock");
    }
  });

  // --------------------------------------------------------------------------
  // MANUAL CARD P2P PAYMENT INFO & ADMIN CONFIRM / REJECT / EXPIRE
  // --------------------------------------------------------------------------
  router.get(
    "/api/payments/manual-card-info",
    requireRoles("student", "courier", "admin"),
    (_req, res) => {
      const card = getManualCardConfig();
      res.json({
        configured: card.configured,
        cardNumber: card.cardNumber,
        cardHolder: card.cardHolder,
        bankName: card.bankName,
        paymentDeadlineMinutes: card.paymentDeadlineMinutes,
      });
    }
  );

  router.post(
    "/api/admin/orders/:id/payment/confirm",
    requireAdminAuth,
    adminCourierWriteLimiter,
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        if (!isPgConfigured()) {
          res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
          return;
        }
        const orderId = String(req.params.id ?? "");
        const parsed = parseWithZod(adminConfirmPaymentSchema, req.body ?? {});
        const result = await pgRepo.confirmManualCardPayment(actor, orderId, parsed.note);
        broadcastState();
        res.status(200).json({ ...result, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not confirm manual payment");
      }
    }
  );

  router.post(
    "/api/admin/orders/:id/payment/reject",
    requireAdminAuth,
    adminCourierWriteLimiter,
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        if (!isPgConfigured()) {
          res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
          return;
        }
        const orderId = String(req.params.id ?? "");
        const parsed = parseWithZod(adminRejectPaymentSchema, req.body ?? {});
        const result = await pgRepo.rejectManualCardPayment(actor, orderId, parsed.reason);
        broadcastState();
        res.status(200).json({ ...result, state: await snapshotFor(actor) });
      } catch (err) {
        sendError(res, err, "Could not reject manual payment");
      }
    }
  );

  router.post(
    "/api/admin/orders/payments/expire",
    requireAdminAuth,
    adminCourierWriteLimiter,
    async (req, res) => {
      try {
        if (!isPgConfigured()) {
          res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
          return;
        }
        const limit = Number(req.body?.limit ?? 50);
        const result = await pgRepo.expirePendingManualPayments(Number.isFinite(limit) ? limit : 50);
        if (result.expiredCount > 0) broadcastState();
        res.status(200).json(result);
      } catch (err) {
        sendError(res, err, "Could not expire pending payments");
      }
    }
  );

  // --------------------------------------------------------------------------
  // ADMIN CONTROLS (Fail-closed RBAC)
  // --------------------------------------------------------------------------
  router.post("/api/disputes/:id/resolve", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const disputeId = String(req.params.id ?? "");
      const parsed = parseWithZod(disputeResolveSchema, req.body);
      if (isPgConfigured()) {
        const dispute = await pgRepo.resolveDispute(actor, disputeId, parsed.decision, parsed.note);
        broadcastState();
        res.json({ ...dispute, state: await snapshotFor(actor) });
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      const dispute = store.resolveDispute(disputeId, parsed.decision);
      broadcastState();
      res.json({ ...dispute, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not resolve dispute");
    }
  });

  router.post("/api/admin/students/:id/student-id", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      if (!isPgConfigured()) {
        res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
        return;
      }
      const studentId = String(req.params.id ?? "");
      const parsed = parseWithZod(adminUpdateStudentIdSchema, req.body);
      const updated = await pgRepo.adminUpdateStudentId(
        actor,
        studentId,
        parsed.studentIdCode,
        parsed.note
      );
      broadcastState();
      res.json({ ...updated, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not update Student ID");
    }
  });

  router.post("/api/admin/restaurants/:id/status", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const status = String(req.body?.status ?? "");
    if (status !== "verified" && status !== "pending" && status !== "suspended") {
      res.status(400).json({ error: "status must be 'verified', 'pending', or 'suspended'" });
      return;
    }
    try {
      const restId = String(req.params.id ?? "");
      const rest = isPgConfigured()
        ? await pgRepo.updateRestaurantStatus(actor, restId, status)
        : store.updateRestaurantStatus(restId, status);
      broadcastState();
      res.json({ ...rest, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not update restaurant status");
    }
  });

  router.post("/api/admin/restaurants/:id/commission", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const rate = Number(req.body?.commissionRate);
    if (!Number.isFinite(rate)) {
      res.status(400).json({ error: "commissionRate must be a valid number between 0.05 and 0.25" });
      return;
    }
    try {
      const restId = String(req.params.id ?? "");
      const rest = isPgConfigured()
        ? await pgRepo.updateRestaurantCommission(actor, restId, rate)
        : store.updateRestaurantCommission(restId, rate);
      broadcastState();
      res.json({ ...rest, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not update commission");
    }
  });

  router.get("/api/admin/couriers/applications", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      if (!isPgConfigured()) {
        res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
        return;
      }
      const applications = await pgRepo.listCourierApplications(actor);
      res.json({ applications });
    } catch (err) {
      sendError(res, err, "Could not fetch courier applications");
    }
  });

  router.post(
    "/api/admin/couriers/:id/review",
    requireAdminAuth,
    adminCourierWriteLimiter,
    async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      if (!isPgConfigured()) {
        res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
        return;
      }
      const courierId = String(req.params.id ?? "");
      const parsed = parseWithZod(adminCourierReviewSchema, req.body);
      const result = await pgRepo.reviewCourierApplication(actor, courierId, parsed);
      broadcastState();
      res.json({ ...result, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not review courier application");
    }
  });

  router.post(
    "/api/admin/couriers/:id/suspend",
    requireAdminAuth,
    adminCourierWriteLimiter,
    async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      if (!isPgConfigured()) {
        res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
        return;
      }
      const courierId = String(req.params.id ?? "");
      const parsed = parseWithZod(adminCourierSuspendSchema, req.body);
      const result = await pgRepo.suspendCourier(actor, courierId, parsed);
      broadcastState();
      res.json({ ...result, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not suspend courier");
    }
  });

  router.post(
    "/api/admin/couriers/:id/reinstate",
    requireAdminAuth,
    adminCourierWriteLimiter,
    async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      if (!isPgConfigured()) {
        res.status(503).json({ error: "DATABASE_URL required.", code: "DB_REQUIRED" });
        return;
      }
      const courierId = String(req.params.id ?? "");
      const parsed = parseWithZod(adminCourierReinstateSchema, req.body ?? {});
      const result = await pgRepo.reinstateCourier(actor, courierId, parsed);
      broadcastState();
      res.json({ ...result, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not reinstate courier");
    }
  });

  router.post("/api/admin/students/:id/verify", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const studentId = String(req.params.id ?? "");
      const parsed = parseWithZod(studentVerifyReviewSchema, req.body);
      if (isPgConfigured()) {
        const student = await pgRepo.reviewStudentVerification(
          actor,
          studentId,
          parsed.status,
          parsed.note
        );
        broadcastState();
        res.json({ ...student, state: await snapshotFor(actor) });
        return;
      }
      const student = store.verifyStudentApplication(studentId, parsed.status);
      broadcastState();
      res.json({ ...student, state: await snapshotFor(actor) });
    } catch (err) {
      sendError(res, err, "Could not verify student");
    }
  });

  router.post("/api/demo/reset", requireAdminAuth, async (req, res) => {
    if (isProductionEnv() || isPgConfigured()) {
      res.status(403).json({
        error: "Demo reset is disabled when PostgreSQL or production mode is active.",
        code: "DEMO_RESET_DISABLED",
      });
      return;
    }
    const actor = await resolveActorFromRequest(req);
    store.resetDemo();
    broadcastState();
    res.json({ ok: true, state: await snapshotFor(actor) });
  });

  // --------------------------------------------------------------------------
  // VOICE AI (Authenticated + Role-checked)
  // --------------------------------------------------------------------------
  router.post("/api/voice/simulate", requireAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const requestedRole = (req.body?.role as VoiceRole) ?? "student";
    if (!["restaurant", "student", "courier", "safety_check"].includes(requestedRole)) {
      res.status(400).json({ error: "Invalid voice role." });
      return;
    }
    if (requestedRole === "restaurant" && actor.role !== "restaurant" && actor.role !== "admin") {
      res.status(403).json({ error: "Forbidden: only restaurants or admins may use restaurant voice tools." });
      return;
    }
    if (requestedRole === "safety_check" && actor.role !== "admin") {
      res.status(403).json({ error: "Forbidden: only admins may invoke safety_check voice tools." });
      return;
    }
    if (requestedRole === "student" && actor.role === "restaurant") {
      res.status(403).json({ error: "Forbidden: restaurant accounts cannot impersonate students in Voice AI." });
      return;
    }
    if (requestedRole === "courier" && actor.role !== "admin") {
      const canActAsCourier = isPgConfigured()
        ? await pgRepo.canActorUseCourierVoice(actor)
        : actor.role === "courier";
      if (!canActAsCourier) {
        res.status(403).json({ error: "Forbidden: eligible approved courier profile required for courier voice tools." });
        return;
      }
    }
    const lang: VoiceLang = req.body?.lang === "uz" ? "uz" : "en";
    const currency: "UZS" | "USD" =
      req.body?.currency === "USD"
        ? "USD"
        : req.body?.currency === "UZS"
        ? "UZS"
        : lang === "uz"
        ? "UZS"
        : "USD";
    const includeAudio = req.body?.includeAudio !== false;
    const prompt = String(req.body?.prompt ?? "").trim();
    if (!prompt) {
      res.status(400).json({ error: "prompt is required" });
      return;
    }

    const result = await runVoiceTurn({
      role: requestedRole,
      lang,
      currency,
      userPrompt: prompt,
      previousInteractionId: req.body?.previousInteractionId,
      studentAuthUserId: actor.authUserId ?? null,
      actor,
    });

    const tts = includeAudio ? await synthesizeVoiceAudio(result.replyText, lang) : null;

    const logEntry = {
      role: requestedRole,
      direction: "browser_sandbox" as const,
      callerLabel: `Authenticated (${actor.role}, ${lang.toUpperCase()})`,
      summary: result.toolUsed ? `Executed ${result.toolUsed}` : "Voice conversation turn",
      toolCallName: result.toolUsed,
      transcript: [
        { speaker: "caller" as const, text: prompt },
        ...(result.toolUsed ? [{ speaker: "tool" as const, text: `Called ${result.toolUsed}()` }] : []),
        { speaker: "ai" as const, text: result.replyText },
      ],
    };

    const log = isPgConfigured()
      ? await pgRepo.addVoiceLog({ actorUserId: actor.userId ?? null, ...logEntry })
      : store.addVoiceLog(logEntry);

    broadcastState();
    res.json({
      ...result,
      audioBase64: tts?.audioBase64,
      audioMimeType: tts?.mimeType,
      ttsModel: tts?.model,
      ttsVoice: tts?.voice,
      log,
      state: await snapshotFor(actor),
    });
  });

  router.post("/api/voice/tts", requireAuth, async (req, res) => {
    const text = String(req.body?.text ?? "").trim();
    const lang: VoiceLang = req.body?.lang === "uz" ? "uz" : "en";
    if (!text) {
      res.status(400).json({ error: "text is required" });
      return;
    }
    const tts = await synthesizeVoiceAudio(text, lang);
    if (!tts) {
      res.status(503).json({ error: "Neural TTS unavailable; use browser voice fallback." });
      return;
    }
    res.json({ ok: true, ...tts });
  });

  router.post("/api/voice/transcribe", requireAuth, async (req, res) => {
    const audioBase64 = String(req.body?.audioBase64 ?? "").trim();
    const mimeType = String(req.body?.mimeType ?? "audio/wav").trim() || "audio/wav";
    const lang: VoiceLang = req.body?.lang === "en" ? "en" : "uz";
    if (!audioBase64) {
      res.status(400).json({ error: "audioBase64 is required" });
      return;
    }
    const audioBuffer = Buffer.from(audioBase64, "base64");
    const stt = await transcribeAudioBuffer(audioBuffer, mimeType, lang);
    if (!stt) {
      res.status(503).json({ error: "Transcription unavailable or empty audio." });
      return;
    }
    res.json({ ok: true, ...stt });
  });

  return router;
}
