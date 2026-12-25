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
import { requireAdminAuth } from "../middleware/security.js";
import { getSupabasePersistenceStatus } from "../supabaseSync.js";

export function createApiRouter(broadcastState: () => void): Router {
  const router = Router();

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
        strictRbac: config.security.strictRbac,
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

  router.get("/api/admin/persistence-status", requireAdminAuth, async (_req, res) => {
    const status = await getSupabasePersistenceStatus();
    res.json(status);
  });

  router.get("/api/state", (_req, res) => {
    res.json(store.getSnapshot());
  });

  router.post("/api/batches", (req, res) => {
    try {
      const batch = store.publishBatch({
        restaurantId: req.body.restaurantId,
        title: String(req.body.title ?? "Surplus Meal"),
        quantity: Number(req.body.quantity ?? 6),
        originalPrice: Number(req.body.originalPrice ?? 4.0),
        minPrice: req.body.minPrice ? Number(req.body.minPrice) : undefined,
        minutesUntilClose: Number(req.body.minutesUntilClose ?? 90),
        storageType: req.body.storageType ?? "hot",
        allergens: Array.isArray(req.body.allergens) ? req.body.allergens : ["halal"],
        sourceChannel: req.body.sourceChannel ?? "merchant_web",
      });
      broadcastState();
      res.status(201).json({ ...batch, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to publish batch" });
    }
  });

  router.post("/api/orders", (req, res) => {
    try {
      const order = store.createOrder(req.body);
      broadcastState();
      res.status(201).json({ ...order, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create order" });
    }
  });

  router.post("/api/orders/:id/cancel", (req, res) => {
    try {
      const orderId = String(req.params.id ?? "");
      const order = store.cancelOrder(orderId);
      broadcastState();
      res.json({ ...order, state: store.getSnapshot() });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Cancel failed" });
    }
  });

  router.post("/api/orders/:id/pickup", (req, res) => {
    try {
      const orderId = String(req.params.id ?? "");
      const order = store.confirmPickupQr(orderId);
      broadcastState();
      res.json({ ...order, state: store.getSnapshot() });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Pickup QR failed" });
    }
  });

  router.post("/api/orders/:id/deliver", (req, res) => {
    try {
      const orderId = String(req.params.id ?? "");
      const order = store.verifyDeliveryPin(orderId, String(req.body.pin ?? ""));
      broadcastState();
      res.json({ ...order, state: store.getSnapshot() });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Delivery PIN failed" });
    }
  });

  router.post("/api/orders/:id/pin-issue", (req, res) => {
    try {
      const order = store.flagPinIssue(req.params.id);
      broadcastState();
      res.json({ ...order, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "PIN issue escalation failed" });
    }
  });

  router.post("/api/couriers/:id/toggle", (req, res) => {
    try {
      const courier = store.toggleCourierOnline(req.params.id);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not toggle courier status" });
    }
  });

  router.post("/api/couriers/:id/agreement", (req, res) => {
    try {
      const courier = store.signCourierAgreement(req.params.id);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not sign courier agreement" });
    }
  });

  router.post("/api/couriers/:id/breach", (req, res) => {
    try {
      const debtUsd = Number(req.body?.debtUsd ?? 4.5);
      const courier = store.simulateCourierBreach(req.params.id, Number.isFinite(debtUsd) ? debtUsd : 4.5);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not simulate courier breach" });
    }
  });

  router.post("/api/couriers/:id/pay-debt", (req, res) => {
    try {
      const courier = store.payCourierDebt(req.params.id);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not settle courier debt" });
    }
  });

  router.post("/api/couriers/:id/reset-lock", (req, res) => {
    try {
      const courier = store.resetCourierLock(req.params.id);
      broadcastState();
      res.json({ ...courier, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not reset courier lock" });
    }
  });

  router.post("/api/disputes/:id/resolve", requireAdminAuth, (req, res) => {
    const decision = String(req.body?.decision ?? "");
    if (decision !== "dismiss" && decision !== "approve_appeal" && decision !== "uphold") {
      res.status(400).json({ error: "decision must be 'dismiss', 'approve_appeal', or 'uphold'" });
      return;
    }
    try {
      const dispute = store.resolveDispute(String(req.params.id), decision);
      broadcastState();
      res.json({ ...dispute, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not resolve dispute" });
    }
  });

  router.post("/api/admin/restaurants/:id/status", requireAdminAuth, (req, res) => {
    const status = String(req.body?.status ?? "");
    if (status !== "verified" && status !== "pending" && status !== "suspended") {
      res.status(400).json({ error: "status must be 'verified', 'pending', or 'suspended'" });
      return;
    }
    try {
      const rest = store.updateRestaurantStatus(String(req.params.id), status);
      broadcastState();
      res.json({ ...rest, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not update restaurant status" });
    }
  });

  router.post("/api/admin/restaurants/:id/commission", requireAdminAuth, (req, res) => {
    const rate = Number(req.body?.commissionRate);
    if (!Number.isFinite(rate)) {
      res.status(400).json({ error: "commissionRate must be a valid number between 0.05 and 0.25" });
      return;
    }
    try {
      const rest = store.updateRestaurantCommission(String(req.params.id), rate);
      broadcastState();
      res.json({ ...rest, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not update commission" });
    }
  });

  router.post("/api/admin/students/:id/verify", requireAdminAuth, (req, res) => {
    const status = String(req.body?.status ?? "");
    if (status !== "verified" && status !== "rejected") {
      res.status(400).json({ error: "status must be 'verified' or 'rejected'" });
      return;
    }
    try {
      const student = store.verifyStudentApplication(String(req.params.id), status);
      broadcastState();
      res.json({ ...student, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not verify student" });
    }
  });

  router.post("/api/demo/reset", (_req, res) => {
    const snapshot = store.resetDemo();
    broadcastState();
    res.json({ ok: true, state: snapshot });
  });

  router.post("/api/voice/simulate", async (req, res) => {
    const role = (req.body.role as VoiceRole) ?? "restaurant";
    const lang: VoiceLang = req.body.lang === "uz" ? "uz" : "en";
    const currency: "UZS" | "USD" =
      req.body.currency === "USD"
        ? "USD"
        : req.body.currency === "UZS"
        ? "UZS"
        : lang === "uz"
        ? "UZS"
        : "USD";
    const includeAudio = req.body.includeAudio !== false;
    const prompt = String(req.body.prompt ?? "").trim();
    if (!prompt) {
      res.status(400).json({ error: "prompt is required" });
      return;
    }

    const result = await runVoiceTurn({
      role,
      lang,
      currency,
      userPrompt: prompt,
      previousInteractionId: req.body.previousInteractionId,
    });

    const tts = includeAudio ? await synthesizeVoiceAudio(result.replyText, lang) : null;

    const log = store.addVoiceLog({
      role,
      direction: "browser_sandbox",
      callerLabel: `Judge Sandbox (${role}, ${lang.toUpperCase()})`,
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
      state: store.getSnapshot(),
    });
  });

  router.post("/api/voice/tts", async (req, res) => {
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

  router.post("/api/voice/transcribe", async (req, res) => {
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
