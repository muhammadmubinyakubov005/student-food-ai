import crypto from "node:crypto";
import { Router } from "express";
import { getPaymentSecrets, isProductionEnv } from "../config.js";
import { isPgConfigured } from "../db/pool.js";
import { pgRepo } from "../db/repository.js";
import { parseWithZod, refundOrderSchema } from "../db/schemas.js";
import { requireAdminAuth, resolveActorFromRequest } from "../middleware/security.js";
import { HttpError, store } from "../store.js";

function timingSafeEqualStr(a: string, b: string): boolean {
  const hA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hA, hB);
}

export function createPaymentsRouter(broadcastState: () => void): Router {
  const router = Router();

  router.get("/api/payments/summary", requireAdminAuth, async (_req, res) => {
    try {
      if (isPgConfigured()) {
        const summary = await pgRepo.getPaymentsSummary();
        res.json(summary);
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      res.json({
        payments: store.payments,
        weeklyPayouts: store.getWeeklyPayouts(),
      });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(500).json({ error: err instanceof Error ? err.message : "Summary failed" });
    }
  });

  router.post("/api/payments/:orderId/refund", requireAdminAuth, async (req, res) => {
    const actor = await resolveActorFromRequest(req);
    const idempotencyKey = String(req.headers["idempotency-key"] ?? "").trim();
    const orderIdParam = String(req.params.orderId ?? "");

    try {
      const parsed = parseWithZod(refundOrderSchema, req.body ?? {});
      if (isPgConfigured()) {
        const out = await pgRepo.refundOrder(
          actor,
          orderIdParam,
          parsed.reason,
          parsed.amountUsd,
          idempotencyKey || undefined
        );
        if (out.idempotentReplay) {
          res.setHeader("X-Idempotency-Replayed", "true");
        }
        broadcastState();
        res.json({ ...out, state: await pgRepo.getSnapshotForActor(actor) });
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      const order = store.refundOrder(orderIdParam, parsed.reason, parsed.amountUsd);
      broadcastState();
      res.json({ ...order, state: store.getSnapshotForActor(actor) });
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
    const idempotencyKey = String(req.headers["idempotency-key"] ?? "").trim();

    try {
      if (isPgConfigured()) {
        const out = await pgRepo.executeSundayPayout(actor, idempotencyKey || undefined);
        if (out.idempotentReplay) {
          res.setHeader("X-Idempotency-Replayed", "true");
        }
        broadcastState();
        res.json({ ...out, state: await pgRepo.getSnapshotForActor(actor) });
        return;
      }
      if (isProductionEnv()) {
        res.status(503).json({ error: "DATABASE_URL required in production.", code: "DB_REQUIRED" });
        return;
      }
      const payout = store.executeSundayPayout();
      broadcastState();
      res.json({ payout, state: store.getSnapshotForActor(actor) });
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.statusCode).json({ error: err.message, code: err.code });
        return;
      }
      res.status(400).json({ error: err instanceof Error ? err.message : "Payout execution failed" });
    }
  });

  /**
   * Payme JSON-RPC 2.0 Webhook (sandbox-safe, fail-closed auth in production)
   */
  router.post("/api/payments/payme/webhook", async (req, res) => {
    const rpcId = req.body?.id ?? 1;
    const { paymeKey, enforcePayme } = getPaymentSecrets();

    if (enforcePayme) {
      if (!paymeKey) {
        res.status(503).json({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32504, message: "Payme key is not configured on server" },
        });
        return;
      }
      const auth = String(req.headers.authorization ?? "");
      const expected = `Basic ${Buffer.from(`Paycom:${paymeKey}`).toString("base64")}`;
      if (!timingSafeEqualStr(auth, expected)) {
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

    if (!orderCode) {
      res.status(400).json({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -31050, message: "Order code is required" },
      });
      return;
    }

    if (
      params.amount !== undefined &&
      (!Number.isFinite(Number(params.amount)) || Number(params.amount) <= 0)
    ) {
      res.status(400).json({
        jsonrpc: "2.0",
        id: rpcId,
        error: { code: -31001, message: "Incorrect amount" },
      });
      return;
    }

    if (method === "CheckPerformTransaction") {
      if (isPgConfigured()) {
        try {
          await pgRepo.checkGatewayOrder(
            orderCode,
            params.amount !== undefined ? Number(params.amount) : undefined
          );
        } catch (err) {
          const code =
            err instanceof HttpError && err.code === "AMOUNT_MISMATCH" ? -31001 : -31050;
          res.status(err instanceof HttpError ? err.statusCode : 400).json({
            jsonrpc: "2.0",
            id: rpcId,
            error: {
              code,
              message: err instanceof Error ? err.message : "Order check failed",
            },
          });
          return;
        }
      }
      res.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: { allow: true },
      });
      return;
    }

    if (method === "CreateTransaction") {
      const txId = String(params.id ?? "").trim();
      if (!txId) {
        res.status(400).json({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32602, message: "Transaction id is required" },
        });
        return;
      }
      if (isPgConfigured()) {
        try {
          await pgRepo.checkGatewayOrder(
            orderCode,
            params.amount !== undefined ? Number(params.amount) : undefined
          );
        } catch (err) {
          const code =
            err instanceof HttpError && err.code === "AMOUNT_MISMATCH" ? -31001 : -31050;
          res.status(err instanceof HttpError ? err.statusCode : 400).json({
            jsonrpc: "2.0",
            id: rpcId,
            error: {
              code,
              message: err instanceof Error ? err.message : "Order check failed",
            },
          });
          return;
        }
      }
      res.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: { create_time: Date.now(), transaction: txId, state: 1 },
      });
      return;
    }

    if (method === "PerformTransaction" || method === "CancelTransaction") {
      const txId = String(params.id ?? "").trim();
      if (!txId) {
        res.status(400).json({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32602, message: "Transaction id is required" },
        });
        return;
      }
      try {
        const action = method === "CancelTransaction" ? "cancel" : "confirm";
        const amountUsd = params.amount !== undefined ? Number(params.amount) : undefined;
        let out: { txId: string; idempotentReplay: boolean };
        if (isPgConfigured()) {
          const pgOut = await pgRepo.processGatewayWebhook("payme", {
            orderCode,
            action,
            txId,
            amountUsd,
          });
          out = {
            txId: String(pgOut.txId ?? txId),
            idempotentReplay: Boolean(pgOut.idempotentReplay),
          };
        } else if (isProductionEnv()) {
          res.status(503).json({
            jsonrpc: "2.0",
            id: rpcId,
            error: { code: -32000, message: "DATABASE_URL required in production" },
          });
          return;
        } else {
          out = store.processGatewayWebhook("payme", { orderCode, action, txId, amountUsd });
        }
        broadcastState();
        res.json({
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            transaction: out.txId,
            ...(action === "cancel"
              ? { cancel_time: Date.now(), state: -1 }
              : { perform_time: Date.now(), state: 2 }),
            idempotentReplay: out.idempotentReplay,
          },
        });
        return;
      } catch (err) {
        res.status(err instanceof HttpError ? err.statusCode : 400).json({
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
   * Click Shop API Webhook (action=0 Prepare, action=1 Complete) — fail-closed signature check
   */
  router.post("/api/payments/click/webhook", async (req, res) => {
    const clickTransId = String(req.body?.click_trans_id ?? "").trim();
    const serviceId = String(req.body?.service_id ?? "").trim();
    const merchantTransId = String(req.body?.merchant_trans_id ?? "").trim();
    const amountRaw = req.body?.amount;
    const action = Number(req.body?.action ?? 1);
    const signTime = String(req.body?.sign_time ?? "").trim();
    const signString = String(req.body?.sign_string ?? "").trim();
    const errorCode = Number(req.body?.error ?? 0);

    if (!clickTransId || !merchantTransId) {
      res.status(400).json({
        error: -8,
        error_note: "click_trans_id and merchant_trans_id are required",
      });
      return;
    }

    if (amountRaw !== undefined && (!Number.isFinite(Number(amountRaw)) || Number(amountRaw) <= 0)) {
      res.status(400).json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        error: -2,
        error_note: "Incorrect parameter amount",
      });
      return;
    }

    const { clickSecret, enforceClick } = getPaymentSecrets();
    let signatureValid = false;
    if (clickSecret && signString) {
      const digestInput = `${clickTransId}${serviceId}${clickSecret}${merchantTransId}${String(amountRaw ?? "")}${action}${signTime}`;
      const expectedMd5 = crypto.createHash("md5").update(digestInput).digest("hex");
      signatureValid = timingSafeEqualStr(expectedMd5.toLowerCase(), signString.toLowerCase());
    }

    if (enforceClick && !signatureValid) {
      res.status(403).json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        error: -1,
        error_note: "SIGN CHECK FAILED!",
      });
      return;
    }

    if (action === 0) {
      if (isPgConfigured()) {
        try {
          await pgRepo.checkGatewayOrder(
            merchantTransId,
            amountRaw !== undefined ? Number(amountRaw) : undefined
          );
        } catch (err) {
          const clickErr =
            err instanceof HttpError && err.code === "ORDER_NOT_FOUND"
              ? -5
              : err instanceof HttpError && err.code === "ORDER_NOT_PAYABLE"
              ? -9
              : -2;
          res.status(err instanceof HttpError ? err.statusCode : 400).json({
            click_trans_id: clickTransId,
            merchant_trans_id: merchantTransId,
            error: clickErr,
            error_note: err instanceof Error ? err.message : "Order check failed",
          });
          return;
        }
      }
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
      const gwAction = errorCode < 0 ? "cancel" : "confirm";
      const amountUsd = amountRaw !== undefined ? Number(amountRaw) : undefined;
      let out: { txId: string; orderCode: string; idempotentReplay: boolean };
      if (isPgConfigured()) {
        const pgOut = await pgRepo.processGatewayWebhook("click", {
          orderCode: merchantTransId,
          action: gwAction,
          txId: clickTransId,
          amountUsd,
        });
        out = {
          txId: String(pgOut.txId ?? clickTransId),
          orderCode: String(pgOut.orderCode ?? merchantTransId),
          idempotentReplay: Boolean(pgOut.idempotentReplay),
        };
      } else if (isProductionEnv()) {
        res.status(503).json({
          click_trans_id: clickTransId,
          merchant_trans_id: merchantTransId,
          error: -7,
          error_note: "DATABASE_URL required in production",
        });
        return;
      } else {
        out = store.processGatewayWebhook("click", {
          orderCode: merchantTransId,
          action: gwAction,
          txId: clickTransId,
          amountUsd,
        });
      }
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
      res.status(err instanceof HttpError ? err.statusCode : 400).json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        error: -2,
        error_note: err instanceof Error ? err.message : "Click webhook failed",
      });
    }
  });

  return router;
}
