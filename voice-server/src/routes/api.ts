import { Router } from "express";
import { config } from "../config.js";
import { HttpError, store } from "../store.js";
import {
  runVoiceTurn,
  synthesizeVoiceAudio,
  transcribeAudioBuffer,
  VoiceLang,
  VoiceRole,
} from "../geminiTools.js";
import {
  createRateLimiter,
  requireAdminAuth,
  requireAuth,
  requireRoles,
  resolveActorFromRequest,
} from "../middleware/security.js";
import { getSupabasePersistenceStatus } from "../supabaseSync.js";

export function createApiRouter(
  broadcastState: () => void,
  options?: { disablePinRateLimit?: boolean }
): Router {
  const router = Router();
  const pinRateLimiter = options?.disablePinRateLimit
    ? (_req: unknown, _res: unknown, next: () => void) => next()
    : createRateLimiter({ windowMs: 5 * 60_000, max: 15, keyPrefix: "pin" });

  router.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "student-food-ai-voice-server",
      model: config.geminiModel,
      ttsModel: config.geminiTtsModel,
      ttsVoice: config.geminiTtsVoice,
      twilioConfigured: config.twilio.isConfigured,
      supabaseConfigured: config.supabase.isConfigured,
      persistenceMode: config.supabase.isConfigured ? "supabase_postgres" : "in_memory_demo",
      security: {
        rateLimitEnabled: true,
        strictRbac: true,
        corsAllowlistCount: config.corsOrigins.length,
        twilioSignatureEnforced: config.twilio.enforceSignature,
      },
      payments: {
        paymeWebhookReady: true,
        paymeEnforceAuth: config.payments.paymeEnforceAuth,
        clickWebhookReady: true,
        clickEnforceSignature: config.payments.clickEnforceSignature,
      },
    });
  });

  // Authoritative server-side role & profile lookup (reads public.users.role)
  router.get("/api/auth/me", requireAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    res.json({
      authenticated: true,
      authUserId: actor.authUserId,
      userId: actor.userId ?? null,
      email: actor.email ?? "",
      fullName: actor.fullName ?? "",
      role: actor.role,
      isActive: actor.isActive,
    });
  });

  router.get("/api/admin/persistence-status", requireAdminAuth, async (_req, res) => {
    const status = await getSupabasePersistenceStatus();
    res.json(status);
  });

  // Scoped snapshot: unauthenticated callers receive ONLY public catalog data
  router.get("/api/state", async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    res.json(store.getSnapshotForActor(actor));
  });

  router.post("/api/batches", requireRoles("restaurant", "admin"), async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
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
      res.status(201).json({ ...batch, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to publish batch" });
    }
  });

  router.post("/api/orders", requireRoles("student", "courier", "admin"), async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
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
      res.status(201).json({ ...order, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create order" });
    }
  });

  router.post(
    "/api/orders/:id/cancel",
    requireRoles("student", "courier", "admin"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const orderId = String(req.params.id ?? "");
        const order = store.cancelOrder(orderId, actor);
        broadcastState();
        res.json({ ...order, state: store.getSnapshotForActor(actor) });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
          return;
        }
        res.status(400).json({ error: err instanceof Error ? err.message : "Cancel failed" });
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
        const qrCode = String(req.body?.qrCode ?? "");
        const order = store.confirmPickupQr(orderId, qrCode);
        broadcastState();
        res.json({
          ...order,
          deliveryPin: actor.role === "admin" ? "****" : "",
          state: store.getSnapshotForActor(actor),
        });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
          return;
        }
        res.status(400).json({ error: err instanceof Error ? err.message : "Pickup QR failed" });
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
        const order = store.verifyDeliveryPin(orderId, String(req.body?.pin ?? ""));
        broadcastState();
        res.json({
          ...order,
          deliveryPin: "",
          state: store.getSnapshotForActor(actor),
        });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
          return;
        }
        res.status(400).json({ error: err instanceof Error ? err.message : "Delivery PIN failed" });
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
        const order = store.flagPinIssue(orderId);
        broadcastState();
        res.json({ ...order, deliveryPin: "", state: store.getSnapshotForActor(actor) });
      } catch (err) {
        if (err instanceof HttpError) {
          res.status(err.statusCode).json({ error: err.message, code: err.code });
          return;
        }
        res.status(400).json({ error: err instanceof Error ? err.message : "PIN issue escalation failed" });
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
        const courier = store.toggleCourierOnline(courierId);
        broadcastState();
        res.json({ ...courier, state: store.getSnapshotForActor(actor) });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Could not toggle courier status" });
      }
    }
  );

  router.post(
    "/api/couriers/:id/agreement",
    requireRoles("courier", "student", "admin"),
    async (req, res) => {
      const actor = await resolveActorFromRequest(req);
      try {
        const courierId = String(req.params.id ?? "");
        const courier = store.signCourierAgreement(courierId);
        broadcastState();
        res.json({ ...courier, state: store.getSnapshotForActor(actor) });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Could not sign courier agreement" });
      }
    }
  );

  router.post("/api/couriers/:id/breach", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const courierId = String(req.params.id ?? "");
      const debtUsd = Number(req.body?.debtUsd ?? 4.5);
      const courier = store.simulateCourierBreach(courierId, Number.isFinite(debtUsd) ? debtUsd : 4.5);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not simulate courier breach" });
    }
  });

  router.post("/api/couriers/:id/pay-debt", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const courierId = String(req.params.id ?? "");
      const courier = store.payCourierDebt(courierId);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not settle courier debt" });
    }
  });

  router.post("/api/couriers/:id/reset-lock", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    try {
      const courierId = String(req.params.id ?? "");
      const courier = store.resetCourierLock(courierId);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not reset courier lock" });
    }
  });

  router.post("/api/disputes/:id/resolve", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const decision = String(req.body?.decision ?? "");
    if (decision !== "dismiss" && decision !== "approve_appeal" && decision !== "uphold") {
      res.status(400).json({ error: "decision must be 'dismiss', 'approve_appeal', or 'uphold'" });
      return;
    }
    try {
      const dispute = store.resolveDispute(String(req.params.id ?? ""), decision);
      broadcastState();
      res.json({ ...dispute, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not resolve dispute" });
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
      const rest = store.updateRestaurantStatus(String(req.params.id ?? ""), status);
      broadcastState();
      res.json({ ...rest, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not update restaurant status" });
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
      const rest = store.updateRestaurantCommission(String(req.params.id ?? ""), rate);
      broadcastState();
      res.json({ ...rest, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not update commission" });
    }
  });

  router.post("/api/admin/students/:id/verify", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const status = String(req.body?.status ?? "");
    if (status !== "verified" && status !== "rejected") {
      res.status(400).json({ error: "status must be 'verified' or 'rejected'" });
      return;
    }
    try {
      const student = store.verifyStudentApplication(String(req.params.id ?? ""), status);
      broadcastState();
      res.json({ ...student, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not verify student" });
    }
  });

  router.post("/api/demo/reset", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    store.resetDemo();
    broadcastState();
    res.json({ ok: true, state: store.getSnapshotForActor(actor) });
  });

  router.post("/api/voice/simulate", requireAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const requestedRole = (req.body?.role as VoiceRole) ?? "student";
    if (requestedRole === "restaurant" && actor.role !== "restaurant" && actor.role !== "admin") {
      res.status(403).json({ error: "Forbidden: only restaurants or admins may use restaurant voice tools." });
      return;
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
    });

    const tts = includeAudio ? await synthesizeVoiceAudio(result.replyText, lang) : null;

    const log = store.addVoiceLog({
      role: requestedRole,
      direction: "browser_sandbox",
      callerLabel: `Authenticated (${actor.role}, ${lang.toUpperCase()})`,
      summary: result.toolUsed ? `Executed ${result.toolUsed}` : "Voice conversation turn",
      toolCallName: result.toolUsed,
      transcript: [
        { speaker: "caller", text: prompt },
        ...(result.toolUsed ? [{ speaker: "tool" as const, text: `Called ${result.toolUsed}()` }] : []),
        { speaker: "ai", text: result.replyText },
      ],
    });

    broadcastState();
    res.json({
      ...result,
      audioBase64: tts?.audioBase64,
      audioMimeType: tts?.mimeType,
      ttsModel: tts?.model,
      ttsVoice: tts?.voice,
      log,
      state: store.getSnapshotForActor(actor),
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
