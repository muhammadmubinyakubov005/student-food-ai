import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { createApp } from "../src/app.js";
import { closeDbPool } from "../src/db/pool.js";
import { maskPaymentRef, pgRepo } from "../src/db/repository.js";
import { AuthActor, setTokenVerifierForTest } from "../src/middleware/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const readMig = (name: string) =>
  fs.readFileSync(path.join(repoRoot, "supabase/migrations", name), "utf8");

const BOOTSTRAP_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN CREATE PUBLICATION supabase_realtime; END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY, email TEXT);
CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID LANGUAGE SQL STABLE AS $$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
$$;
`;

async function reqJson(
  baseUrl: string,
  urlPath: string,
  opts: { method?: string; token?: string; adminKey?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts.headers ?? {}),
  };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.adminKey) headers["x-admin-api-key"] = opts.adminKey;
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: resp.status, json };
}

describe("Manual Card Payment Backend API & Concurrency (TASK 201)", { skip: !DB_URL }, () => {
  let pool: Pool;
  let server: http.Server;
  let baseUrl = "";
  const runTag = crypto.randomUUID().slice(0, 8);
  const adminKey = `test-admin-key-${runTag}`;
  const prevAdminKey = process.env.ADMIN_API_KEY;
  const prevCardNum = process.env.MANUAL_CARD_NUMBER;

  let studentA: AuthActor;
  let studentB: AuthActor;
  let restaurantActor: AuthActor;
  let adminJwtActor: AuthActor;
  let inactiveAdminActor: AuthActor;

  let batchActiveId = "";
  let batchExpiredId = "";
  let restId = "";
  const createdUserIds: string[] = [];
  const createdAuthUserIds: string[] = [];

  before(async () => {
    process.env.ADMIN_API_KEY = adminKey;
    process.env.MANUAL_CARD_NUMBER = "8600 0000 0000 1234";
    await closeDbPool();

    pool = new Pool({ connectionString: DB_URL });
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(BOOTSTRAP_SQL);
      await c.query("COMMIT");
      const hasBase = await c.query(`SELECT to_regclass('public.orders') AS tbl`);
      if (!hasBase.rows[0].tbl) {
        for (const mig of [
          "001_core_schema.sql",
          "002_rls_security.sql",
          "004_realtime_and_auth.sql",
          "005_p0_security_hardening.sql",
          "006_p1_production_architecture.sql",
          "007_student_courier_ecosystem.sql",
          "008_courier_defense_and_privacy.sql",
        ]) {
          await c.query("BEGIN");
          await c.query(readMig(mig));
          await c.query("COMMIT");
        }
      }
      await c.query("BEGIN");
      await c.query(readMig("009_manual_card_verification_and_outbox.sql"));
      await c.query("COMMIT");

      // Seed isolated actors + verified students + restaurant + 2 batches
      const mkUser = async (email: string, name: string, role: AuthActor["role"], isActive = true) => {
        const authId = crypto.randomUUID();
        await c.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [authId, email]);
        createdAuthUserIds.push(authId);
        const r = await c.query(
          `INSERT INTO public.users (auth_user_id, email, full_name, role, is_active)
           VALUES ($1, $2, $3, $4::public.user_role, $5) RETURNING id`,
          [authId, email, name, role, isActive]
        );
        const userId = r.rows[0].id as string;
        createdUserIds.push(userId);
        return {
          authenticated: true,
          authUserId: authId,
          userId,
          email,
          fullName: name,
          role,
          isActive,
          authMode: "supabase_jwt" as const,
        };
      };

      studentA = await mkUser(`t201_sa_${runTag}@test.local`, "Student A", "student", true);
      studentB = await mkUser(`t201_sb_${runTag}@test.local`, "Student B", "student", true);
      restaurantActor = await mkUser(`t201_r_${runTag}@test.local`, "Rest Owner", "restaurant", true);
      adminJwtActor = await mkUser(`t201_adm_${runTag}@test.local`, "Admin JWT", "admin", true);
      inactiveAdminActor = await mkUser(`t201_iadm_${runTag}@test.local`, "Inactive Admin", "admin", false);

      await c.query(
        `INSERT INTO public.students (user_id, university_name, student_id_code, verification_state)
         VALUES ($1, 'TUIT', $2, 'verified'), ($3, 'TUIT', $4, 'verified')`,
        [studentA.userId, `T201-A-${runTag}`, studentB.userId, `T201-B-${runTag}`]
      );
      const rIns = await c.query(
        `INSERT INTO public.restaurants (owner_user_id, name, category, address, campus_zone, phone, verification_state)
         VALUES ($1, 'T201 Kitchen', 'Uzbek', '125 Campus St', 'Zone A', '+998901234567', 'verified') RETURNING id`,
        [restaurantActor.userId]
      );
      restId = rIns.rows[0].id as string;

      const b1 = await c.query(
        `INSERT INTO public.food_batches (restaurant_id, title, storage_type, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, status)
         VALUES ($1, 'T201 Plov', 'hot', NOW(), NOW() + INTERVAL '3 hours', NOW() + INTERVAL '3 hours', 6.00, 3.00, 10, 10, 'active') RETURNING id`,
        [restId]
      );
      batchActiveId = b1.rows[0].id as string;

      const b2 = await c.query(
        `INSERT INTO public.food_batches (restaurant_id, title, storage_type, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, status)
         VALUES ($1, 'T201 Old Samsa', 'hot', NOW() - INTERVAL '4 hours', NOW() - INTERVAL '1 minute', NOW() - INTERVAL '1 minute', 4.00, 2.00, 4, 0, 'sold_out') RETURNING id`,
        [restId]
      );
      batchExpiredId = b2.rows[0].id as string;
    } finally {
      c.release();
    }

    const tokenMap: Record<string, AuthActor> = {
      "tok-sa": studentA,
      "tok-sb": studentB,
      "tok-rest": restaurantActor,
      "tok-admin": adminJwtActor,
      "tok-inactive-admin": inactiveAdminActor,
    };
    setTokenVerifierForTest(async (tok) => tokenMap[tok] ?? null);

    const { app } = createApp({ disablePinRateLimit: true });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    setTokenVerifierForTest(null);
    if (prevAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = prevAdminKey;
    if (prevCardNum === undefined) delete process.env.MANUAL_CARD_NUMBER;
    else process.env.MANUAL_CARD_NUMBER = prevCardNum;

    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (pool && createdUserIds.length > 0) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`DELETE FROM public.notification_outbox WHERE order_id IN (SELECT id FROM public.orders WHERE restaurant_id = $1)`, [restId]);
        await c.query(`DELETE FROM public.payments WHERE order_id IN (SELECT id FROM public.orders WHERE restaurant_id = $1)`, [restId]);
        await c.query(`DELETE FROM public.transactions WHERE restaurant_id = $1`, [restId]);
        await c.query(`DELETE FROM public.order_items WHERE order_id IN (SELECT id FROM public.orders WHERE restaurant_id = $1)`, [restId]);
        await c.query(`DELETE FROM public.orders WHERE restaurant_id = $1`, [restId]);
        await c.query(`DELETE FROM public.food_batches WHERE restaurant_id = $1`, [restId]);
        await c.query(`DELETE FROM public.restaurants WHERE id = $1`, [restId]);
        await c.query(`DELETE FROM public.students WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
        await c.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
        if (createdAuthUserIds.length > 0) {
          await c.query(`DELETE FROM auth.users WHERE id = ANY($1::uuid[])`, [createdAuthUserIds]);
        }
        await c.query("COMMIT");
      } catch {
        await c.query("ROLLBACK").catch(() => {});
      } finally {
        c.release();
      }
    }
    await pool?.end();
    await closeDbPool();
  });

  it("1. Creates card_p2p order in pending_payment, hides QR/PIN, creates atomic outbox row, and masks audit ref", async () => {
    assert.equal(maskPaymentRef("REF-998877"), "****8877");
    const res = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 2,
        paymentMethod: "card_p2p",
        paymentRef: `  PAY-${runTag}-001  `,
        idempotencyKey: `idem-${runTag}-1`,
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json.status, "pending_payment");
    assert.equal(res.json.pickupQrCode, "");
    assert.equal(res.json.deliveryPin, "");
    assert.ok(res.json.paymentDeadlineAt);

    const orderId = String(res.json.id);
    const dbCheck = await pool.query(
      `SELECT p.status AS pay_status,
              (SELECT COUNT(*)::int FROM public.notification_outbox WHERE order_id = $1) AS outbox_cnt,
              (SELECT payload->>'paymentRefMasked' FROM public.audit_logs WHERE entity_id = $1::text AND action = 'ORDER_CREATED' LIMIT 1) AS masked_ref
       FROM public.payments p WHERE p.order_id = $1`,
      [orderId]
    );
    assert.equal(dbCheck.rows[0].pay_status, "pending_verification");
    assert.equal(dbCheck.rows[0].outbox_cnt, 1);
    assert.equal(dbCheck.rows[0].masked_ref, "****-001");
  });

  it("2 & 12. Rejects duplicate normalized payment_ref with 409 and creates zero outbox rows on failure", async () => {
    const beforeOutbox = await pool.query(`SELECT COUNT(*)::int AS cnt FROM public.notification_outbox`);
    const dup = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sb",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `pay-${runTag}-001`,
        idempotencyKey: `idem-${runTag}-dup`,
      },
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.code, "DUPLICATE_PAYMENT_REF");
    const afterOutbox = await pool.query(`SELECT COUNT(*)::int AS cnt FROM public.notification_outbox`);
    assert.equal(afterOutbox.rows[0].cnt, beforeOutbox.rows[0].cnt);
  });

  it("3. Idempotent replay returns 200 without creating duplicate order or outbox notification", async () => {
    const replay = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 2,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-001`,
        idempotencyKey: `idem-${runTag}-1`,
      },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.idempotentReplay, true);
    assert.equal(replay.json.pickupQrCode, "");
    assert.equal(replay.json.deliveryPin, "");
    const outboxCnt = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.notification_outbox WHERE order_id = $1`,
      [replay.json.id]
    );
    assert.equal(outboxCnt.rows[0].cnt, 1);
  });

  it("4 & 9. Admin confirm transitions to confirmed/held, sets 3m cancel deadline, handles api_key NULL admin, and unlocks QR/PIN only for owner", async () => {
    const listBefore = await reqJson(baseUrl, "/api/orders/customer", { token: "tok-sa" });
    const pendingOrd = (listBefore.json.orders as Array<Record<string, unknown>>)[0];
    assert.equal(pendingOrd.pickupQrCode, "");
    assert.equal(pendingOrd.deliveryPin, "");

    const orderId = String(pendingOrd.id);
    const confirm = await reqJson(baseUrl, `/api/admin/orders/${orderId}/payment/confirm`, {
      method: "POST",
      adminKey,
      body: { note: "Verified in bank app" },
    });
    assert.equal(confirm.status, 200);
    assert.equal(confirm.json.status, "confirmed");
    assert.equal(confirm.json.idempotentReplay, false);
    assert.ok(confirm.json.cancelDeadlineAt);

    // Idempotent second confirm
    const confirm2 = await reqJson(baseUrl, `/api/admin/orders/${orderId}/payment/confirm`, {
      method: "POST",
      adminKey,
    });
    assert.equal(confirm2.status, 200);
    assert.equal(confirm2.json.idempotentReplay, true);

    // api_key mode must store verified_by_admin = NULL
    const pRow = await pool.query(
      `SELECT status, verified_by_admin, verified_at FROM public.payments WHERE order_id = $1`,
      [orderId]
    );
    assert.equal(pRow.rows[0].status, "held");
    assert.equal(pRow.rows[0].verified_by_admin, null);
    assert.ok(pRow.rows[0].verified_at);

    // Student A (owner) now sees QR + PIN; Student B sees 0 orders
    const listAfterA = await reqJson(baseUrl, "/api/orders/customer", { token: "tok-sa" });
    const confirmedOrd = (listAfterA.json.orders as Array<Record<string, unknown>>).find((o) => o.id === orderId);
    assert.ok(confirmedOrd && String(confirmedOrd.pickupQrCode).startsWith("QR-"));
    assert.match(String(confirmedOrd?.deliveryPin), /^\d{4}$/);

    const listAfterB = await reqJson(baseUrl, "/api/orders/customer", { token: "tok-sb" });
    assert.equal((listAfterB.json.orders as unknown[]).length, 0);
  });

  it("5 & 6. Admin reject restores stock atomically; parallel confirm vs reject allows only one winner", async () => {
    const stockBefore = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
        .remaining_qty
    );
    const created = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sb",
      body: {
        batchId: batchActiveId,
        quantity: 2,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-RACE`,
        idempotencyKey: `idem-${runTag}-race`,
      },
    });
    assert.equal(created.status, 201);
    const orderId = String(created.json.id);

    // Parallel confirm (JWT admin) vs reject (JWT admin)
    const [rConfirm, rReject] = await Promise.all([
      reqJson(baseUrl, `/api/admin/orders/${orderId}/payment/confirm`, { method: "POST", token: "tok-admin" }),
      reqJson(baseUrl, `/api/admin/orders/${orderId}/payment/reject`, {
        method: "POST",
        token: "tok-admin",
        body: { reason: "No transfer found" },
      }),
    ]);
    const statuses = [rConfirm.status, rReject.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    const pRow = await pool.query(`SELECT status, verified_by_admin FROM public.payments WHERE order_id = $1`, [
      orderId,
    ]);
    assert.equal(pRow.rows[0].verified_by_admin, adminJwtActor.userId);
    if (rReject.status === 200) {
      const stockAfter = Number(
        (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
          .remaining_qty
      );
      assert.equal(stockAfter, stockBefore);
    }
  });

  it("7 & 8. Multi-batch reject/expire restores inventory once, enforces over-cap, and does not reactivate expired batch", async () => {
    const created = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-MULTI`,
        idempotencyKey: `idem-${runTag}-multi`,
      },
    });
    assert.equal(created.status, 201);
    const orderId = String(created.json.id);

    // Attach expired sold_out batch with over-cap quantity=5 (> initial_qty=4)
    await pool.query(
      `INSERT INTO public.order_items (order_id, food_batch_id, quantity, unit_price_usd, line_total_usd)
       VALUES ($1, $2, 5, 2.00, 10.00)`,
      [orderId, batchExpiredId]
    );

    const stockActiveBefore = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
        .remaining_qty
    );

    // Fire parallel reject + cancel
    const [rej, can] = await Promise.all([
      reqJson(baseUrl, `/api/admin/orders/${orderId}/payment/reject`, {
        method: "POST",
        token: "tok-admin",
        body: { reason: "Invalid ref" },
      }),
      reqJson(baseUrl, `/api/orders/${orderId}/cancel`, { method: "POST", token: "tok-sa" }),
    ]);
    assert.ok(rej.status === 200 || can.status === 200);

    const batches = await pool.query(
      `SELECT id, remaining_qty, initial_qty, status FROM public.food_batches WHERE id = ANY($1::uuid[])`,
      [[batchActiveId, batchExpiredId]]
    );
    const byId = new Map(batches.rows.map((r) => [r.id as string, r]));
    assert.equal(byId.get(batchActiveId)?.remaining_qty, Math.min(10, stockActiveBefore + 1));
    assert.equal(byId.get(batchExpiredId)?.remaining_qty, 4, "Over-cap must clamp to initial_qty=4");
    assert.equal(byId.get(batchExpiredId)?.status, "sold_out", "Expired batch must NOT reactivate to active");
  });

  it("10. Enforces strict auth on admin payment endpoints and manual-card-info", async () => {
    assert.equal((await reqJson(baseUrl, "/api/payments/manual-card-info")).status, 401);
    assert.equal((await reqJson(baseUrl, "/api/payments/manual-card-info", { token: "tok-rest" })).status, 403);
    const cardOk = await reqJson(baseUrl, "/api/payments/manual-card-info", { token: "tok-sa" });
    assert.equal(cardOk.status, 200);
    assert.equal(cardOk.json.configured, true);

    assert.equal(
      (await reqJson(baseUrl, "/api/admin/orders/00000000-0000-0000-0000-000000000001/payment/confirm", { method: "POST" })).status,
      401
    );
    assert.equal(
      (await reqJson(baseUrl, "/api/admin/orders/00000000-0000-0000-0000-000000000001/payment/confirm", { method: "POST", token: "tok-sa" })).status,
      403
    );
    assert.equal(
      (await reqJson(baseUrl, "/api/admin/orders/00000000-0000-0000-0000-000000000001/payment/reject", { method: "POST", token: "tok-inactive-admin" })).status,
      403
    );
  });

  it("11. Expires past-deadline pending_payment orders and restores inventory once", async () => {
    const stockBefore = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
        .remaining_qty
    );
    const created = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sb",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-EXP`,
        idempotencyKey: `idem-${runTag}-exp`,
      },
    });
    assert.equal(created.status, 201);
    const orderId = String(created.json.id);

    await pool.query(
      `UPDATE public.orders SET payment_deadline_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [orderId]
    );

    const exp = await pgRepo.expirePendingManualPayments(20);
    assert.ok(exp.orderIds.includes(orderId));

    const ordRow = await pool.query(
      `SELECT o.status, o.inventory_restored_at, p.status AS pay_status
       FROM public.orders o JOIN public.payments p ON p.order_id = o.id
       WHERE o.id = $1`,
      [orderId]
    );
    assert.equal(ordRow.rows[0].status, "expired");
    assert.ok(ordRow.rows[0].inventory_restored_at);
    assert.equal(ordRow.rows[0].pay_status, "expired");

    const stockAfter = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
        .remaining_qty
    );
    assert.equal(stockAfter, stockBefore);
  });

  it("P1-1: Payout & summary include ONLY held/succeeded/captured/settled and exclude pending/rejected/expired/cancelled/refunded/NULL", async () => {
    // Create a pending order (pending_verification) — must NOT be included in payout
    const pendOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P11-PEND`,
        idempotencyKey: `idem-${runTag}-p11-pend`,
      },
    });
    assert.equal(pendOrd.status, 201);
    const pendOrderId = String(pendOrd.json.id);

    // Create a confirmed (held) order — MUST be included in payout
    const heldOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sb",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P11-HELD`,
        idempotencyKey: `idem-${runTag}-p11-held`,
      },
    });
    assert.equal(heldOrd.status, 201);
    const heldOrderId = String(heldOrd.json.id);
    const conf = await reqJson(baseUrl, `/api/admin/orders/${heldOrderId}/payment/confirm`, {
      method: "POST",
      adminKey,
    });
    assert.equal(conf.status, 200);

    // Summary & Sunday payout must settle ONLY held/confirmed payments, never pending/rejected/expired/refunded
    const summaryBefore = await reqJson(baseUrl, "/api/payments/summary", { adminKey });
    assert.equal(summaryBefore.status, 200);

    const payout = await reqJson(baseUrl, "/api/payments/payouts/run-sunday", {
      method: "POST",
      adminKey,
      headers: { "idempotency-key": `payout-${runTag}` },
    });
    assert.equal(payout.status, 200);

    const settledCheck = await pool.query(
      `SELECT order_id, status, payout_batch_id FROM public.payments WHERE order_id = ANY($1::uuid[])`,
      [[pendOrderId, heldOrderId]]
    );
    const byOrder = new Map(settledCheck.rows.map((r) => [r.order_id as string, r]));
    assert.equal(byOrder.get(pendOrderId)?.payout_batch_id, null, "pending_verification must NOT be settled");
    assert.ok(byOrder.get(heldOrderId)?.payout_batch_id, "held payment MUST be settled");

    // Verify no rejected/expired/cancelled/refunded payment has payout_batch_id
    const badSettled = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.payments
       WHERE status IN ('pending_verification', 'rejected', 'expired', 'cancelled', 'refunded')
         AND payout_batch_id IS NOT NULL`
    );
    assert.equal(badSettled.rows[0].cnt, 0);
  });

  it("P1-2: Rejects refund on pending_payment (409 PAYMENT_NOT_REFUNDABLE) and enforces single debit under parallel refunds", async () => {
    const pendOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P12-PEND`,
        idempotencyKey: `idem-${runTag}-p12-pend`,
      },
    });
    assert.equal(pendOrd.status, 201);
    const pendId = String(pendOrd.json.id);

    const refPend = await reqJson(baseUrl, `/api/payments/${pendId}/refund`, {
      method: "POST",
      adminKey,
      body: { reason: "Attempt refund on pending" },
    });
    assert.equal(refPend.status, 409);
    assert.equal(refPend.json.code, "PAYMENT_NOT_REFUNDABLE");

    // Confirm a second order, then fire two parallel full refunds -> strictly 1 succeeds, 1 debit
    const confOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sb",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P12-HELD`,
        idempotencyKey: `idem-${runTag}-p12-held`,
      },
    });
    assert.equal(confOrd.status, 201);
    const confId = String(confOrd.json.id);
    assert.equal(
      (await reqJson(baseUrl, `/api/admin/orders/${confId}/payment/confirm`, { method: "POST", adminKey })).status,
      200
    );

    const [rf1, rf2] = await Promise.all([
      reqJson(baseUrl, `/api/payments/${confId}/refund`, { method: "POST", adminKey, body: { reason: "Race 1" } }),
      reqJson(baseUrl, `/api/payments/${confId}/refund`, { method: "POST", adminKey, body: { reason: "Race 2" } }),
    ]);
    assert.deepEqual([rf1.status, rf2.status].sort(), [200, 409]);

    const debits = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM public.transactions WHERE order_id = $1 AND tx_type = 'admin_refund'`,
      [confId]
    );
    assert.equal(debits.rows[0].cnt, 1, "Parallel refunds must produce strictly 1 admin_refund debit");
  });

  it("P1-3: Blocks transitionOrder bypass on pending_payment (409) for restaurant, student, and admin", async () => {
    const pendOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P13-BYPASS`,
        idempotencyKey: `idem-${runTag}-p13-bypass`,
      },
    });
    assert.equal(pendOrd.status, 201);
    const pendId = String(pendOrd.json.id);

    for (const call of [
      reqJson(baseUrl, `/api/orders/${pendId}/transition`, { method: "POST", token: "tok-rest", body: { status: "confirmed" } }),
      reqJson(baseUrl, `/api/orders/${pendId}/transition`, { method: "POST", token: "tok-sa", body: { status: "cancelled" } }),
      reqJson(baseUrl, `/api/orders/${pendId}/transition`, { method: "POST", token: "tok-admin", body: { status: "confirmed" } }),
    ]) {
      const r = await call;
      assert.equal(r.status, 409);
      assert.equal(r.json.code, "PENDING_PAYMENT_TRANSITION_FORBIDDEN");
    }

    // QR/PIN must still be empty because payment was NOT confirmed
    const cust = await reqJson(baseUrl, "/api/orders/customer", { token: "tok-sa" });
    const row = (cust.json.orders as Array<Record<string, unknown>>).find((o) => o.id === pendId);
    assert.equal(row?.status, "pending_payment");
    assert.equal(row?.pickupQrCode, "");
    assert.equal(row?.deliveryPin, "");
  });

  it("P2-1: Cancelling pending_payment sets payment=cancelled with ZERO refund debit; cancelling confirmed keeps refund debit", async () => {
    // 1. Pending payment cancel -> 0 refund debit, payment.status='cancelled', stock restored once
    const stockBefore = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
        .remaining_qty
    );
    const pendOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P21-PEND`,
        idempotencyKey: `idem-${runTag}-p21-pend`,
      },
    });
    assert.equal(pendOrd.status, 201);
    const pendId = String(pendOrd.json.id);

    const cancelPend = await reqJson(baseUrl, `/api/orders/${pendId}/cancel`, { method: "POST", token: "tok-sa" });
    assert.equal(cancelPend.status, 200);
    assert.equal(cancelPend.json.status, "cancelled");

    const pendCheck = await pool.query(
      `SELECT p.status AS pay_status,
              (SELECT COUNT(*)::int FROM public.transactions WHERE order_id = $1 AND tx_type = 'order_cancel_refund') AS refund_tx_cnt
       FROM public.payments p WHERE p.order_id = $1`,
      [pendId]
    );
    assert.equal(pendCheck.rows[0].pay_status, "cancelled");
    assert.equal(pendCheck.rows[0].refund_tx_cnt, 0, "Pending cancel must NOT write order_cancel_refund debit");

    const stockAfter = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchActiveId])).rows[0]
        .remaining_qty
    );
    assert.equal(stockAfter, stockBefore);

    // 2. Confirmed order cancel -> preserves payment.status='refunded' and 1 order_cancel_refund debit
    const confOrd = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-sb",
      body: {
        batchId: batchActiveId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `PAY-${runTag}-P21-CONF`,
        idempotencyKey: `idem-${runTag}-p21-conf`,
      },
    });
    assert.equal(confOrd.status, 201);
    const confId = String(confOrd.json.id);
    assert.equal(
      (await reqJson(baseUrl, `/api/admin/orders/${confId}/payment/confirm`, { method: "POST", adminKey })).status,
      200
    );
    const cancelConf = await reqJson(baseUrl, `/api/orders/${confId}/cancel`, { method: "POST", token: "tok-sb" });
    assert.equal(cancelConf.status, 200);

    const confCheck = await pool.query(
      `SELECT p.status AS pay_status,
              (SELECT COUNT(*)::int FROM public.transactions WHERE order_id = $1 AND tx_type = 'order_cancel_refund') AS refund_tx_cnt
       FROM public.payments p WHERE p.order_id = $1`,
      [confId]
    );
    assert.equal(confCheck.rows[0].pay_status, "refunded");
    assert.equal(confCheck.rows[0].refund_tx_cnt, 1, "Confirmed cancel must preserve order_cancel_refund debit");
  });

  it("P2-2: payments.ts sanitizes unexpected internal errors to 500 INTERNAL_ERROR without leaking DB details", async () => {
    const origSummary = pgRepo.getPaymentsSummary.bind(pgRepo);
    (pgRepo as unknown as { getPaymentsSummary: () => Promise<never> }).getPaymentsSummary = async () => {
      throw new Error("FATAL: relation public.secret_internal_table does not exist at postgres://user:pass@host");
    };
    try {
      const resp = await reqJson(baseUrl, "/api/payments/summary", { adminKey });
      assert.equal(resp.status, 500);
      assert.equal(resp.json.code, "INTERNAL_ERROR");
      assert.doesNotMatch(String(resp.json.error), /secret_internal_table|postgres:\/\//i);
    } finally {
      (pgRepo as unknown as { getPaymentsSummary: typeof origSummary }).getPaymentsSummary = origSummary;
    }
  });
});
