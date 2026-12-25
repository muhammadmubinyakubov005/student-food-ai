import crypto from "node:crypto";
import { Router } from "express";
import { config } from "../config.js";
import { requireAdminAuth, resolveActorFromRequest } from "../middleware/security.js";
import { HttpError, store } from "../store.js";

interface CachedIdempotencyEntry {
  status: number;
  body: unknown;
  expiresAt: number;
}

const idempotencyCache = new Map<string, CachedIdempotencyEntry>();
const IDEMPOTENCY_TTL_MS = 10 * 60_000;

function readIdempotency(key: string): CachedIdempotencyEntry | null {
  if (!key) return null;
  const now = Date.now();
  const entry = idempotencyCache.get(key);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    idempotencyCache.delete(key);
    return null;
  }
  return entry;
}

function saveIdempotency(key: string, status: number, body: unknown): void {
  if (!key) return;
  const now = Date.now();
  if (idempotencyCache.size > 500) {
    for (const [k, v] of idempotencyCache.entries()) {
      if (now >= v.expiresAt) idempotencyCache.delete(k);
    }
  }
  idempotencyCache.set(key, {
    status,
    body,
    expiresAt: now + IDEMPOTENCY_TTL_MS,
  });
}

export function createPaymentsRouter(broadcastState: () => void): Router {
  const router = Router();

  router.get("/api/payments/summary", requireAdminAuth, (_req, res) => {
    res.json({
      payments: store.payments,
      weeklyPayouts: store.getWeeklyPayouts(),
    });
  });

  router.post("/api/payments/:orderId/refund", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const rawKey = String(req.headers["idempotency-key"] ?? "").trim();
    const orderIdParam = String(req.params.orderId ?? "");
    const cacheKey = rawKey ? `refund:${orderIdParam}:${rawKey}` : "";
    const cached = readIdempotency(cacheKey);
    if (cached) {
      res.setHeader("X-Idempotency-Replayed", "true");
      res.status(cached.status).json(cached.body);
      return;
    }

    try {
      const reason = String(req.body?.reason ?? "Admin refund issued").trim();
      const amountUsd =
        req.body?.amountUsd !== undefined ? Number(req.body.amountUsd) : undefined;
      const order = store.refundOrder(
        orderIdParam,
        reason || "Admin refund issued",
        amountUsd
      );
      const body = { ...order, state: store.getSnapshotForActor(actor) };
      saveIdempotency(cacheKey, 200, body);
      broadcastState();
      res.json(body);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Refund failed" });
    }
  });

  router.post("/api/payments/payouts/run-sunday", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const rawKey = String(req.headers["idempotency-key"] ?? "").trim();
    const cacheKey = rawKey ? `payout:${rawKey}` : "";
    const cached = readIdempotency(cacheKey);
    if (cached) {
      res.setHeader("X-Idempotency-Replayed", "true");
      res.status(cached.status).json(cached.body);
      return;
    }

    try {
      const payout = store.executeSundayPayout();
      const body = { payout, state: store.getSnapshotForActor(actor) };
      saveIdempotency(cacheKey, 200, body);
      broadcastState();
      res.json(body);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Payout execution failed" });
    }
  });

  /**
   * Payme JSON-RPC 2.0 Webhook (sandbox-safe, validates auth & amount)
   */
  router.post("/api/payments/payme/webhook", (req, res) => {
    const rpcId = req.body?.id ?? 1;

    if (config.payments.paymeEnforceAuth) {
      const auth = String(req.headers.authorization ?? "");
      const expected = Buffer.from(`Paycom:${config.payments.paymeTestKey}`).toString("base64");
      if (auth !== `Basic ${expected}`) {
        res.status(401).json({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32504, message: "Insufficient privilege" },
        });
        return;
      }
    }

    const method = String(req.body?.method ?? "");
    const params = (req.body?.params ?? {}) as {
      id?: string;
      amount?: number;
      account?: { order_code?: string; order_id?: string };
    };
    const orderCode = String(params.account?.order_code ?? params.account?.order_id ?? "").trim();

    if (!method) {
      res.status(400).json({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -32600, message: "Invalid JSON-RPC method" },
      });
      return;
    }

    if (params.amount !== undefined && (!Number.isFinite(Number(params.amount)) || Number(params.amount) <= 0)) {
      res.status(400).json({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -31001, message: "Incorrect amount" },
      });
      return;
    }

    if (method === "CheckPerformTransaction") {
      res.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: { allow: Boolean(orderCode) },
      });
      return;
    }

    if (method === "CreateTransaction") {
      const txId = String(params.id ?? `PAYME-${Date.now().toString().slice(-6)}`);
      res.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: { create_time: Date.now(), transaction: txId, state: 1 },
      });
      return;
    }

    if (method === "PerformTransaction" || method === "CancelTransaction") {
      try {
        const txId = String(params.id ?? `PAYME-${Date.now().toString().slice(-6)}`);
        const out = store.processGatewayWebhook("payme", {
          orderCode: orderCode || "SF-101",
          action: method === "CancelTransaction" ? "cancel" : "confirm",
          txId,
          amountUsd: params.amount !== undefined ? Number(params.amount) : undefined,
        });
        broadcastState();
        res.json({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            transaction: out.txId,
            ...(method === "CancelTransaction"
              ? { cancel_time: Date.now(), state: -1 }
              : { perform_time: Date.now(), state: 2 }),
            idempotentReplay: out.idempotentReplay,
          },
        });
        return;
      } catch (err) {
        res.status(400).json({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -31008, message: err instanceof Error ? err.message : "Transaction error" },
        });
        return;
      }
    }

    res.status(400).json({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Unsupported method: ${method}` },
    });
  });

  /**
   * Click Shop API Webhook (action=0 Prepare, action=1 Complete)
   */
  router.post("/api/payments/click/webhook", (req, res) => {
    const clickTransId = String(req.body?.click_trans_id ?? `CLICK-${Date.now().toString().slice(-6)}`);
    const serviceId = String(req.body?.service_id ?? "");
    const merchantTransId = String(req.body?.merchant_trans_id ?? "SF-101").trim();
    const amountRaw = req.body?.amount;
    const action = Number(req.body?.action ?? 1);
    const signTime = String(req.body?.sign_time ?? "");
    const signString = String(req.body?.sign_string ?? "");
    const errorCode = Number(req.body?.error ?? 0);

    if (amountRaw !== undefined && (!Number.isFinite(Number(amountRaw)) || Number(amountRaw) <= 0)) {
      res.status(400).json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        error: -2,
        error_note: "Incorrect parameter amount",
      });
      return;
    }

    let signatureValid = false;
    if (signString) {
      const digestInput = `${clickTransId}${serviceId}${config.payments.clickTestSecret}${merchantTransId}${String(amountRaw ?? "")}${action}${signTime}`;
      const expectedMd5 = crypto.createHash("md5").update(digestInput).digest("hex");
      signatureValid = expectedMd5.toLowerCase() === signString.toLowerCase();
    }

    if (config.payments.clickEnforceSignature && !signatureValid) {
      res.status(403).json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        error: -1,
        error_note: "SIGN CHECK FAILED!",
      });
      return;
    }

    if (action === 0) {
      res.json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        merchant_prepare_id: Date.now(),
        signatureValid,
        error: 0,
        error_note: "Success",
      });
      return;
    }

    try {
      const out = store.processGatewayWebhook("click", {
        orderCode: merchantTransId || "SF-101",
        action: errorCode < 0 ? "cancel" : "confirm",
        txId: clickTransId,
        amountUsd: amountRaw !== undefined ? Number(amountRaw) : undefined,
      });
      broadcastState();
      res.json({
        click_trans_id: out.txId,
        merchant_trans_id: out.orderCode,
        merchant_confirm_id: Date.now(),
        signatureValid,
        idempotentReplay: out.idempotentReplay,
        error: 0,
        error_note: "Success",
      });
    } catch (err) {
      res.status(400).json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        error: -2,
        error_note: err instanceof Error ? err.message : "Click webhook failed",
      });
    }
  });

  return router;
}