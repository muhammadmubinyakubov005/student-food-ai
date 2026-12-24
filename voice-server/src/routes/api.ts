import { Router } from "express";
import { config } from "../config.js";
import { store } from "../store.js";
import { runVoiceTurn, VoiceRole } from "../geminiTools.js";

export function createApiRouter(broadcastState: () => void): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.json({
      ok: true,
      service: "student-food-ai-voice-server",
      model: config.geminiModel,
      twilioConfigured: config.twilio.isConfigured,
      supabaseConfigured: config.supabase.isConfigured,
    });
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
      res.status(201).json(batch);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to publish batch" });
    }
  });

  router.post("/api/orders", (req, res) => {
    try {
      const order = store.createOrder(req.body);
      broadcastState();
      res.status(201).json(order);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create order" });
    }
  });

  router.post("/api/orders/:id/pickup", (req, res) => {
    try {
      const order = store.confirmPickupQr(req.params.id);
      broadcastState();
      res.json(order);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Pickup QR failed" });
    }
  });

  router.post("/api/orders/:id/deliver", (req, res) => {
    try {
      const order = store.verifyDeliveryPin(req.params.id, String(req.body.pin ?? ""));
      broadcastState();
      res.json(order);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Delivery PIN failed" });
    }
  });

  router.post("/api/orders/:id/pin-issue", (req, res) => {
    try {
      const order = store.flagPinIssue(req.params.id);
      broadcastState();
      res.json(order);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "PIN issue escalation failed" });
    }
  });

  router.post("/api/couriers/:id/toggle", (req, res) => {
    try {
      const courier = store.toggleCourierOnline(req.params.id);
      broadcastState();
      res.json(courier);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Could not toggle courier status" });
    }
  });

  router.post("/api/voice/simulate", async (req, res) => {
    const role = (req.body.role as VoiceRole) ?? "restaurant";
    const prompt = String(req.body.prompt ?? "").trim();
    if (!prompt) {
      res.status(400).json({ error: "prompt is required" });
      return;
    }

    const result = await runVoiceTurn({
      role,
      userPrompt: prompt,
      previousInteractionId: req.body.previousInteractionId,
    });

    const log = store.addVoiceLog({
      role,
      direction: "browser_sandbox",
      callerLabel: `Judge Sandbox (${role})`,
      summary: result.toolUsed ? `Executed ${result.toolUsed}` : "Voice conversation turn",
      toolCallName: result.toolUsed,
      transcript: [
        { speaker: "caller", text: prompt },
        ...(result.toolUsed ? [{ speaker: "tool" as const, text: `Called ${result.toolUsed}()` }] : []),
        { speaker: "ai", text: result.replyText },
      ],
    });

    broadcastState();
    res.json({ ...result, log, state: store.getSnapshot() });
  });

  return router;
}
