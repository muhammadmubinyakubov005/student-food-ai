import { Router } from "express";
import { store } from "../store.js";

export function createPaymentsRouter(broadcastState: () => void): Router {
  const router = Router();

  router.get("/api/payments/summary", (_req, res) => {
    res.json({
      payments: store.payments,
      weeklyPayouts: store.getWeeklyPayouts(),
    });
  });

  router.post("/api/payments/:orderId/refund", (req, res) => {
    try {
      const reason = String(req.body?.reason ?? "Admin refund issued").trim();
      const order = store.refundOrder(req.params.orderId, reason || "Admin refund issued");
      broadcastState();
      res.json({ ...order, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Refund failed" });
    }
  });

  router.post("/api/payments/payouts/run-sunday", (_req, res) => {
    try {
      const payout = store.executeSundayPayout();
      broadcastState();
      res.json({ payout, state: store.getSnapshot() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Payout execution failed" });
    }
  });

  /**
   * Payme JSON-RPC 2.0 Test Webhook (sandbox-safe, no real money held)
   */
  router.post("/api/payments/payme/webhook", (req, res) => {
    const rpcId = req.body?.id ?? 1;
    const method = String(req.body?.method ?? "");
    const params = (req.body?.params ?? {}) as {
      id?: string;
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

    if (method === "PerformTransaction") {
      const txId = String(params.id ?? `PAYME-${Date.now().toString().slice(-6)}`);
      const out = store.processGatewayWebhook("payme", {
        orderCode: orderCode || "SF-101",
        action: "confirm",
        txId,
      });
      broadcastState();
      res.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          transaction: out.txId,
          perform_time: Date.now(),
          state: 2,
        },
        state: store.getSnapshot(),
      });
      return;
    }

    if (method === "CancelTransaction") {
      const txId = String(params.id ?? `PAYME-${Date.now().toString().slice(-6)}`);
      const out = store.processGatewayWebhook("payme", {
        orderCode: orderCode || "SF-101",
        action: "cancel",
        txId,
      });
      broadcastState();
      res.json({
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          transaction: out.txId,
          cancel_time: Date.now(),
          state: -1,
        },
        state: store.getSnapshot(),
      });
      return;
    }

    res.status(400).json({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Unsupported method: ${method}` },
    });
  });

  /**
   * Click Shop API Test Webhook (action=0 Prepare, action=1 Complete)
   */
  router.post("/api/payments/click/webhook", (req, res) => {
    const clickTransId = String(req.body?.click_trans_id ?? `CLICK-${Date.now().toString().slice(-6)}`);
    const merchantTransId = String(req.body?.merchant_trans_id ?? "SF-101").trim();
    const action = Number(req.body?.action ?? 1);
    const errorCode = Number(req.body?.error ?? 0);

    if (action === 0) {
      res.json({
        click_trans_id: clickTransId,
        merchant_trans_id: merchantTransId,
        merchant_prepare_id: Date.now(),
        error: 0,
        error_note: "Success",
      });
      return;
    }

    const out = store.processGatewayWebhook("click", {
      orderCode: merchantTransId || "SF-101",
      action: errorCode < 0 ? "cancel" : "confirm",
      txId: clickTransId,
    });
    broadcastState();
    res.json({
      click_trans_id: out.txId,
      merchant_trans_id: out.orderCode,
      merchant_confirm_id: Date.now(),
      error: 0,
      error_note: "Success",
      state: store.getSnapshot(),
    });
  });

  return router;
}