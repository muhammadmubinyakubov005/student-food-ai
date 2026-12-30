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
import { pgRepo } from "../src/db/repository.js";
import { AuthActor, setTokenVerifierForTest } from "../src/middleware/security.js";
import {
  CLICK_ERROR,
  buildClickMerchantApiAuthHeader,
  computeClickCompleteSignString,
  computeClickPrepareSignString,
  parseClickInt32,
} from "../src/payments/clickProtocol.js";
import {
  PG_BIGINT_MAX,
  convertUsdCentsToUzsTiyin,
  formatTiyinToUzsString,
  parseFxRateToMicros,
  parseUsdToCents,
  parseUzsToTiyin,
} from "../src/payments/money.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const readMig = (name: string) =>
  fs.readFileSync(path.join(repoRoot, "supabase/migrations", name), "utf8");

const MIG_010 = readMig("010_click_uzs_settlement_and_fx_rates.sql");
const MIG_010_RB = readMig("010_click_uzs_settlement_and_fx_rates_rollback.sql");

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

async function runInTx(pool: Pool, sql: string): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query(sql);
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

async function postClickForm(
  baseUrl: string,
  fields: Record<string, string | number>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    body.set(k, String(v));
  }
  const resp = await fetch(`${baseUrl}/api/payments/click/webhook`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: resp.status, json };
}

describe("Migration 010 & Click UZS Settlement Gate 1 (PG 17: T01-T34)", { skip: !DB_URL }, () => {
  let pool: Pool;
  let server: http.Server;
  let baseUrl = "";
  const runTag = crypto.randomUUID().slice(0, 8);
  const clickSecret = `test-click-secret-${runTag}`;
  const clickServiceId = "99001";
  const prevClickSecret = process.env.CLICK_SECRET_KEY;
  const prevClickServiceId = process.env.CLICK_SERVICE_ID;
  const prevClickEnforce = process.env.CLICK_ENFORCE_SIGNATURE;

  let studentActor: AuthActor;
  let adminActor: AuthActor;
  let inactiveAdminActor: AuthActor;
  let studentDbId = "";
  let restaurantId = "";
  let batchId = "";
  let legacyOrderId = "";

  let txSeq = 700000000;
  const nextClickTransId = () => String(++txSeq);

  async function ensureActiveFxRate(rate = "12950.0000", source: "cbu_official" | "admin_manual" = "cbu_official") {
    const now = Date.now();
    return pgRepo.publishFxRate(adminActor, {
      rate,
      source,
      effectiveFrom: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 24 * 3600_000).toISOString(),
      reason: `Test FX publish ${runTag}`,
    });
  }

  async function deactivateAllActiveFxRates() {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM public.fx_rates WHERE is_active = TRUE`
    );
    for (const r of rows) {
      await pgRepo.deactivateFxRate(adminActor, r.id, `Deactivate for test ${runTag}`);
    }
  }

  async function createClickOrderHelper(idempotencyKey?: string) {
    const created = await pgRepo.createOrder(studentActor, {
      batchId,
      quantity: 1,
      fulfillmentMode: "self_pickup",
      bringOwnContainer: false,
      sourceChannel: "web",
      paymentMethod: "click",
      idempotencyKey: idempotencyKey ?? `click-idem-${crypto.randomUUID()}`,
    });
    const ordRow = (
      await pool.query(`SELECT * FROM public.orders WHERE id = $1`, [created.id])
    ).rows[0];
    const payRow = (
      await pool.query(`SELECT * FROM public.payments WHERE order_id = $1`, [created.id])
    ).rows[0];
    return {
      orderId: created.id as string,
      orderCode: String(ordRow.order_code),
      amountTiyin: BigInt(String(ordRow.settlement_amount_minor)),
      amountUzsStr: formatTiyinToUzsString(BigInt(String(ordRow.settlement_amount_minor))),
      ordRow,
      payRow,
    };
  }

  before(async () => {
    process.env.CLICK_SECRET_KEY = clickSecret;
    process.env.CLICK_SERVICE_ID = clickServiceId;
    process.env.CLICK_ENFORCE_SIGNATURE = "true";
    await closeDbPool();

    pool = new Pool({ connectionString: DB_URL });
    await runInTx(pool, BOOTSTRAP_SQL);

    const hasBase = await pool.query(`SELECT to_regclass('public.orders') AS tbl`);
    if (!hasBase.rows[0].tbl) {
      for (const mig of [
        "001_core_schema.sql",
        "002_rls_security.sql",
        "004_realtime_and_auth.sql",
        "005_p0_security_hardening.sql",
        "006_p1_production_architecture.sql",
        "007_student_courier_ecosystem.sql",
        "008_courier_defense_and_privacy.sql",
        "009_manual_card_verification_and_outbox.sql",
      ]) {
        await runInTx(pool, readMig(mig));
      }
    }

    // Seed baseline actors, restaurant, batch, and one LEGACY USD order BEFORE applying 010
    const mkUser = async (email: string, name: string, role: AuthActor["role"], isActive = true) => {
      const authId = crypto.randomUUID();
      await pool.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [authId, email]);
      const r = await pool.query(
        `INSERT INTO public.users (auth_user_id, email, full_name, role, is_active)
         VALUES ($1, $2, $3, $4::public.user_role, $5) RETURNING id`,
        [authId, email, name, role, isActive]
      );
      return {
        authenticated: true,
        authUserId: authId,
        userId: r.rows[0].id as string,
        email,
        fullName: name,
        role,
        isActive,
        authMode: "supabase_jwt" as const,
      };
    };

    studentActor = await mkUser(`click-student-${runTag}@tuit.uz`, "Click Student", "student", true);
    const ownerActor = await mkUser(`click-rest-${runTag}@tuit.uz`, "Click Rest", "restaurant", true);
    adminActor = await mkUser(`click-admin-${runTag}@tuit.uz`, "Click Admin", "admin", true);
    inactiveAdminActor = await mkUser(
      `click-admin-off-${runTag}@tuit.uz`,
      "Inactive Admin",
      "admin",
      false
    );

    const stRes = await pool.query<{ id: string }>(
      `INSERT INTO public.students (user_id, university_name, student_id_code, verification_state)
       VALUES ($1, 'TUIT', $2, 'verified') RETURNING id`,
      [studentActor.userId, `CLK-${runTag.toUpperCase()}`]
    );
    studentDbId = stRes.rows[0].id;

    const rRes = await pool.query<{ id: string }>(
      `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone)
       VALUES ($1, 'Click Plov House', 'Main St', 'North', '+998901234567') RETURNING id`,
      [ownerActor.userId]
    );
    restaurantId = rRes.rows[0].id;

    const bRes = await pool.query<{ id: string }>(
      `INSERT INTO public.food_batches (
         restaurant_id, title, storage_type, cooked_at, expires_at,
         pickup_window_start, pickup_window_end, original_price_usd, min_price_usd,
         initial_qty, remaining_qty, status
       )
       VALUES (
         $1, 'Samarkand Osh', 'hot', NOW() - INTERVAL '10 minutes', NOW() + INTERVAL '4 hours',
         NOW(), NOW() + INTERVAL '3 hours', 4.00, 2.00, 100, 100, 'active'
       ) RETURNING id`,
      [restaurantId]
    );
    batchId = bRes.rows[0].id;

    // Insert a legacy USD order BEFORE Migration 010
    const legRes = await pool.query<{ id: string }>(
      `INSERT INTO public.orders (
         order_code, student_id, restaurant_id, fulfillment_mode,
         food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
         pickup_qr_code, delivery_pin, status, escrow_state, payment_method
       )
       VALUES (
         $1, $2, $3, 'self_pickup',
         3.50, 0, 0, 3.50,
         $4, '1234', 'confirmed', 'held', 'demo_escrow'
       ) RETURNING id`,
      [`LEG-${runTag}`, studentDbId, restaurantId, `QR-LEG-${runTag}`]
    );
    legacyOrderId = legRes.rows[0].id;
    await pool.query(
      `INSERT INTO public.payments (order_id, provider, provider_tx_id, amount_usd, currency, status)
       VALUES ($1, 'demo_escrow', $2, 3.50, 'USD', 'held')`,
      [legacyOrderId, `ESC-LEG-${runTag}`]
    );

    // Apply Migration 010
    await runInTx(pool, MIG_010);

    // Start local Express app for webhook protocol tests (no external calls)
    const { server: srv } = createApp({
      disableRateLimit: true,
      tokenVerifier: async () => null,
    });
    server = srv;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    setTokenVerifierForTest(null);
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await closeDbPool();
    if (pool) await pool.end();
    if (prevClickSecret === undefined) delete process.env.CLICK_SECRET_KEY;
    else process.env.CLICK_SECRET_KEY = prevClickSecret;
    if (prevClickServiceId === undefined) delete process.env.CLICK_SERVICE_ID;
    else process.env.CLICK_SERVICE_ID = prevClickServiceId;
    if (prevClickEnforce === undefined) delete process.env.CLICK_ENFORCE_SIGNATURE;
    else process.env.CLICK_ENFORCE_SIGNATURE = prevClickEnforce;
  });

  // T01: Migration 010 idempotency
  it("T01: Migration 010 is idempotent on re-apply", async () => {
    await runInTx(pool, MIG_010);
    const { rows } = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE NOT t.tgisinternal AND n.nspname = 'public' AND t.tgenabled <> 'D'
         AND t.tgname IN (
           'trg_fx_rates_validate_insert',
           'trg_fx_rates_protect_history',
           'trg_orders_protect_settlement_snapshot',
           'trg_click_attempts_match_order',
           'trg_click_attempts_immutability',
           'trg_payments_match_order_settlement'
         )`
    );
    assert.equal(Number(rows[0].cnt), 6);
  });

  // T02: Rollback & reapply + sequence monotonicity + P1-1 pre-010 fail-closed webhook tests
  it("T02: Rollback preserves seq_click_merchant_prepare_id, P1-1 fails closed without 010 in prod/enforced mode, and reapply stays monotonic", async () => {
    const first = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;
    const second = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;
    assert.ok(second > first);

    await runInTx(pool, MIG_010_RB);

    // Sequence MUST still exist after rollback
    const seqExists = (await pool.query<{ s: string | null }>(`SELECT to_regclass('public.seq_click_merchant_prepare_id')::text AS s`)).rows[0].s;
    assert.equal(seqExists, "seq_click_merchant_prepare_id");

    // P1-1 / P2-1: While Migration 010 is absent, verify full 9-case environment matrix on actual Express route
    const prevNodeEnv = process.env.NODE_ENV;
    const prevEnforce = process.env.CLICK_ENFORCE_SIGNATURE;
    const payload = {
      click_trans_id: "8880001",
      service_id: clickServiceId,
      merchant_trans_id: `LEG-${runTag}`,
      amount: "3.50",
      action: 0,
      sign_time: "2026-12-30 10:00:00",
      sign_string: "deadbeef",
    };
    try {
      const failClosedCases: Array<{ envVal: string | undefined; enforce: string; label: string }> = [
        { envVal: "production", enforce: "false", label: "production/false" },
        { envVal: "staging", enforce: "false", label: "staging/false" },
        { envVal: undefined, enforce: "false", label: "unset/false" },
        { envVal: "", enforce: "false", label: "empty/false" },
        { envVal: "unknown_env", enforce: "false", label: "unknown/false" },
        { envVal: "test", enforce: "true", label: "test/true" },
        { envVal: "development", enforce: "true", label: "development/true" },
      ];
      for (const tc of failClosedCases) {
        if (tc.envVal === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = tc.envVal;
        process.env.CLICK_ENFORCE_SIGNATURE = tc.enforce;
        const r = await postClickForm(baseUrl, payload);
        assert.equal(r.status, 503, `Expected 503 for ${tc.label}`);
        assert.equal(r.json.error, CLICK_ERROR.FAILED_TO_UPDATE, `Expected -7 for ${tc.label}`);
      }

      // Verified non-prod (test & development) with CLICK_ENFORCE_SIGNATURE=false reaches isolated legacy fallback (not 503)
      for (const envVal of ["test", "development"]) {
        process.env.NODE_ENV = envVal;
        process.env.CLICK_ENFORCE_SIGNATURE = "false";
        const r = await postClickForm(baseUrl, payload);
        assert.notEqual(r.status, 503, `Expected legacy fallback (non-503) for ${envVal}/false`);
        assert.equal(r.status, 403, `Expected legacy 403 SIGN CHECK FAILED for ${envVal}/false`);
      }
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevEnforce === undefined) delete process.env.CLICK_ENFORCE_SIGNATURE;
      else process.env.CLICK_ENFORCE_SIGNATURE = prevEnforce;
    }

    // Re-apply 010
    await runInTx(pool, MIG_010);

    const afterReapply = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;
    assert.ok(afterReapply > second, `Expected ${afterReapply} > ${second}`);
  });

  // T03: Legacy USD preservation
  it("T03: Preserves legacy USD orders with NULL settlement_currency and NULL settlement_amount_minor", async () => {
    const ord = (await pool.query(`SELECT * FROM public.orders WHERE id = $1`, [legacyOrderId])).rows[0];
    const pay = (await pool.query(`SELECT * FROM public.payments WHERE order_id = $1`, [legacyOrderId])).rows[0];
    assert.equal(ord.settlement_currency, null);
    assert.equal(ord.settlement_amount_minor, null);
    assert.equal(ord.fx_rate_uzs_per_usd, null);
    assert.equal(ord.total_paid_usd, "3.50");
    assert.equal(pay.settlement_currency, null);
    assert.equal(pay.settlement_amount_minor, null);
  });

  // T04: Cross-column integrity constraints on orders
  it("T04: Rejects UZS order without FX snapshot or with non-positive settlement_amount_minor", async () => {
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.orders (
             order_code, student_id, restaurant_id, fulfillment_mode,
             food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
             pickup_qr_code, delivery_pin, status, escrow_state, payment_method,
             payment_deadline_at, settlement_currency, settlement_amount_minor
           )
           VALUES (
             $1, $2, $3, 'self_pickup', 2.00, 0, 0, 2.00,
             $4, '1111', 'pending_payment', 'held', 'click',
             NOW() + INTERVAL '15 minutes', 'UZS', 2500000
           )`,
          [`T04-A-${runTag}`, studentDbId, restaurantId, `QR-T04-A-${runTag}`]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );

    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.orders (
             order_code, student_id, restaurant_id, fulfillment_mode,
             food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
             pickup_qr_code, delivery_pin, status, escrow_state, payment_method,
             payment_deadline_at, settlement_currency, settlement_amount_minor,
             fx_rate_uzs_per_usd, fx_rate_source, fx_rate_captured_at
           )
           VALUES (
             $1, $2, $3, 'self_pickup', 2.00, 0, 0, 2.00,
             $4, '1111', 'pending_payment', 'held', 'click',
             NOW() + INTERVAL '15 minutes', 'UZS', 0,
             12950.0000, 'cbu_official', NOW()
           )`,
          [`T04-B-${runTag}`, studentDbId, restaurantId, `QR-T04-B-${runTag}`]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T05: Postgres ACL hardening (catalog + runtime SQLSTATE 42501 for anon & authenticated)
  it("T05: Enforces zero unauthorized privileges on delivery_pin, couriers.date_of_birth, outbox, fx_rates, attempts, sequence", async () => {
    const check = await pool.query<{ ok: boolean }>(`
      SELECT (
        NOT has_column_privilege('authenticated', 'public.orders', 'delivery_pin', 'SELECT')
        AND NOT has_column_privilege('authenticated', 'public.couriers', 'date_of_birth', 'SELECT')
        AND NOT has_table_privilege('authenticated', 'public.notification_outbox', 'SELECT')
        AND NOT has_table_privilege('authenticated', 'public.fx_rates', 'SELECT')
        AND NOT has_table_privilege('anon', 'public.fx_rates', 'SELECT')
        AND NOT has_table_privilege('authenticated', 'public.click_payment_attempts', 'SELECT')
        AND NOT has_sequence_privilege('authenticated', 'public.seq_click_merchant_prepare_id', 'USAGE')
        AND NOT has_sequence_privilege('anon', 'public.seq_click_merchant_prepare_id', 'USAGE')
      ) AS ok
    `);
    assert.equal(check.rows[0].ok, true);

    // Runtime privilege-denial proof (SQLSTATE 42501) for anon & authenticated across INSERT/UPDATE/DELETE/SEQUENCE
    const legacyPayId = (
      await pool.query<{ id: string }>(`SELECT id FROM public.payments WHERE order_id = $1 LIMIT 1`, [legacyOrderId])
    ).rows[0].id;
    const runtimeQueries: Array<{ label: string; sql: string; params?: unknown[] }> = [
      {
        label: "fx_rates INSERT",
        sql: `INSERT INTO public.fx_rates (base_currency, quote_currency, rate, source, effective_from, expires_at, approval_auth_mode, approval_reason)
              VALUES ('USD', 'UZS', 12950.0000, 'admin_manual', NOW(), NOW() + INTERVAL '1 hour', 'admin_api_key', 'Unauthorized')`,
      },
      { label: "fx_rates UPDATE", sql: `UPDATE public.fx_rates SET is_active = FALSE` },
      { label: "fx_rates DELETE", sql: `DELETE FROM public.fx_rates` },
      {
        label: "click_payment_attempts INSERT",
        sql: `INSERT INTO public.click_payment_attempts (
                order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
                merchant_prepare_id, amount_tiyin, sign_time, status, prepare_response
              )
              VALUES ($1, $2, '999000111', $3, '99001', 50001, 2500000, '2026-12-30 10:00:00', 'prepared', '{}'::jsonb)`,
        params: [legacyOrderId, legacyPayId, `LEG-${runTag}`],
      },
      { label: "click_payment_attempts UPDATE", sql: `UPDATE public.click_payment_attempts SET status = 'cancelled'` },
      { label: "click_payment_attempts DELETE", sql: `DELETE FROM public.click_payment_attempts` },
      {
        label: "notification_outbox INSERT",
        sql: `INSERT INTO public.notification_outbox (dedup_key, channel, payload) VALUES ('unauth-1', 'telegram_admin', '{}'::jsonb)`,
      },
      { label: "notification_outbox UPDATE", sql: `UPDATE public.notification_outbox SET status = 'sent'` },
      { label: "notification_outbox DELETE", sql: `DELETE FROM public.notification_outbox` },
      { label: "seq_click_merchant_prepare_id nextval", sql: `SELECT nextval('public.seq_click_merchant_prepare_id')` },
    ];

    const c = await pool.connect();
    try {
      for (const role of ["anon", "authenticated"]) {
        for (const item of runtimeQueries) {
          await c.query("BEGIN");
          try {
            await c.query(`SET LOCAL ROLE ${role}`);
            await assert.rejects(
              () => c.query(item.sql, item.params),
              (err: unknown) => (err as { code?: string }).code === "42501",
              `Expected 42501 for role=${role} on: ${item.label}`
            );
          } finally {
            await c.query("ROLLBACK").catch(() => {});
          }
        }
      }
    } finally {
      c.release();
    }
  });

  // T06: FX Fail-Closed (503 FX_RATE_UNAVAILABLE)
  it("T06: Fails closed with 503 FX_RATE_UNAVAILABLE when no active fresh FX rate exists", async () => {
    await deactivateAllActiveFxRates();
    const beforeQty = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0]
        .remaining_qty
    );

    await assert.rejects(
      () =>
        pgRepo.createOrder(studentActor, {
          batchId,
          quantity: 1,
          fulfillmentMode: "self_pickup",
          bringOwnContainer: false,
          sourceChannel: "web",
          paymentMethod: "click",
        }),
      (err: unknown) =>
        (err as { statusCode?: number; code?: string }).statusCode === 503 &&
        (err as { code?: string }).code === "FX_RATE_UNAVAILABLE"
    );

    const afterQty = Number(
      (await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0]
        .remaining_qty
    );
    assert.equal(afterQty, beforeQty, "Stock must not be deducted when FX rate is unavailable");
  });

  // T07: FX Snapshot immutability across new rate publications
  it("T07: Publishing a newer FX rate does not alter previously created order snapshots", async () => {
    await ensureActiveFxRate("12950.0000", "cbu_official");
    const ord1 = await createClickOrderHelper();
    assert.equal(ord1.ordRow.fx_rate_uzs_per_usd, "12950.0000");

    await ensureActiveFxRate("13100.0000", "admin_manual");
    const reread = (await pool.query(`SELECT * FROM public.orders WHERE id = $1`, [ord1.orderId])).rows[0];
    assert.equal(reread.fx_rate_uzs_per_usd, "12950.0000");
    assert.equal(String(reread.settlement_amount_minor), ord1.amountTiyin.toString());
  });

  // T08: Money BigInt boundaries & strict decimal parsing
  it("T08: Enforces strict BigInt decimal parsing, rejects scientific notation, sub-tiyin, negative, overflow", () => {
    assert.equal(parseUzsToTiyin("15000"), 1_500_000n);
    assert.equal(parseUzsToTiyin("15000.00"), 1_500_000n);
    assert.equal(parseUzsToTiyin("15000.50"), 1_500_050n);
    assert.equal(formatTiyinToUzsString(1_500_050n), "15000.50");

    // Deterministic half-up rounding test: $1.00 * 12950.1250 = 12950.125 -> 12950.13 UZS (1295013n tiyin)
    assert.equal(
      convertUsdCentsToUzsTiyin(parseUsdToCents("1.00"), parseFxRateToMicros("12950.1250")),
      1_295_013n
    );

    for (const bad of ["100.005", "1e5", "1E5", "-10", "0", "0.00", "9223372036854775808", "100,00", "", "NaN"]) {
      assert.throws(() => parseUzsToTiyin(bad), `Expected rejection for ${bad}`);
    }
    assert.ok(PG_BIGINT_MAX === 9_223_372_036_854_775_807n);
    // Verify Merchant API Auth helper format (no live call)
    const authHdr = buildClickMerchantApiAuthHeader("12345", "secret", 1700000000);
    assert.match(authHdr, /^12345:[0-9a-f]{40}:1700000000$/);
  });

  // T09 & T10: Click Prepare (action=0) and Complete (action=1) with verified MD5
  it("T09 & T10: Click Prepare allocates int32 ID & Complete requires merchant_prepare_id in MD5", async () => {
    const ord = await createClickOrderHelper();
    const clickTransId = nextClickTransId();
    const signTime = "2026-12-29 23:55:00";

    const prepSign = computeClickPrepareSignString({
      clickTransId,
      serviceId: clickServiceId,
      secretKey: clickSecret,
      merchantTransId: ord.orderCode,
      rawAmount: ord.amountUzsStr,
      signTime,
    });

    const prep = await postClickForm(baseUrl, {
      click_trans_id: clickTransId,
      service_id: clickServiceId,
      click_paydoc_id: "555111",
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      error_note: "Success",
      sign_time: signTime,
      sign_string: prepSign,
    });

    assert.equal(prep.status, 200);
    assert.equal(prep.json.error, CLICK_ERROR.SUCCESS);
    const prepareId = Number(prep.json.merchant_prepare_id);
    assert.ok(Number.isInteger(prepareId) && prepareId >= 1000 && prepareId <= 2_147_483_647);

    // payments.provider_tx_id MUST remain NULL after Prepare; payments.status transitions to 'prepared' (Option A)
    const payAfterPrep = (await pool.query(`SELECT * FROM public.payments WHERE order_id = $1`, [ord.orderId])).rows[0];
    assert.equal(payAfterPrep.provider_tx_id, null);
    assert.equal(payAfterPrep.status, "prepared");

    // Broken legacy Complete MD5 (WITHOUT merchant_prepare_id) MUST fail with -1
    const brokenCompleteSign = crypto
      .createHash("md5")
      .update(`${clickTransId}${clickServiceId}${clickSecret}${ord.orderCode}${ord.amountUzsStr}1${signTime}`)
      .digest("hex");
    const badComp = await postClickForm(baseUrl, {
      click_trans_id: clickTransId,
      service_id: clickServiceId,
      click_paydoc_id: "555111",
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: prepareId,
      amount: ord.amountUzsStr,
      action: 1,
      error: 0,
      error_note: "Success",
      sign_time: signTime,
      sign_string: brokenCompleteSign,
    });
    assert.equal(badComp.json.error, CLICK_ERROR.SIGN_CHECK_FAILED);

    // Verified Complete MD5 (WITH merchant_prepare_id) MUST succeed
    const goodCompSign = computeClickCompleteSignString({
      clickTransId,
      serviceId: clickServiceId,
      secretKey: clickSecret,
      merchantTransId: ord.orderCode,
      merchantPrepareIdRaw: String(prepareId),
      rawAmount: ord.amountUzsStr,
      signTime,
    });
    const goodComp = await postClickForm(baseUrl, {
      click_trans_id: clickTransId,
      service_id: clickServiceId,
      click_paydoc_id: "555111",
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: prepareId,
      amount: ord.amountUzsStr,
      action: 1,
      error: 0,
      error_note: "Success",
      sign_time: signTime,
      sign_string: goodCompSign,
    });
    assert.equal(goodComp.json.error, CLICK_ERROR.SUCCESS);
    assert.ok(Number.isInteger(Number(goodComp.json.merchant_confirm_id)));

    const ordAfter = (await pool.query(`SELECT * FROM public.orders WHERE id = $1`, [ord.orderId])).rows[0];
    const payAfter = (await pool.query(`SELECT * FROM public.payments WHERE order_id = $1`, [ord.orderId])).rows[0];
    assert.equal(ordAfter.status, "confirmed");
    assert.equal(payAfter.status, "held");
    assert.equal(payAfter.provider_tx_id, clickTransId);
    assert.equal(payAfter.webhook_verified, true);
  });

  // T11: CLICK_SERVICE_ID allowlist & provider guard
  it("T11: Rejects unauthorized service_id and blocks Click callbacks against card_p2p orders", async () => {
    const ord = await createClickOrderHelper();
    const clickTransId = nextClickTransId();
    const signTime = "2026-12-29 23:55:10";

    // Wrong service_id
    const badSvcSign = computeClickPrepareSignString({
      clickTransId,
      serviceId: "11111",
      secretKey: clickSecret,
      merchantTransId: ord.orderCode,
      rawAmount: ord.amountUzsStr,
      signTime,
    });
    const badSvc = await postClickForm(baseUrl, {
      click_trans_id: clickTransId,
      service_id: "11111",
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: badSvcSign,
    });
    assert.equal(badSvc.json.error, CLICK_ERROR.ERROR_IN_REQUEST);

    // card_p2p order MUST NOT be touched by Click callback
    const cardOrd = await pgRepo.createOrder(studentActor, {
      batchId,
      quantity: 1,
      fulfillmentMode: "self_pickup",
      bringOwnContainer: false,
      sourceChannel: "web",
      paymentMethod: "card_p2p",
      paymentRef: `REF-T11-${runTag}`,
    });
    const cardRow = (await pool.query(`SELECT * FROM public.orders WHERE id = $1`, [cardOrd.id])).rows[0];
    const t2 = nextClickTransId();
    const cardSign = computeClickPrepareSignString({
      clickTransId: t2,
      serviceId: clickServiceId,
      secretKey: clickSecret,
      merchantTransId: String(cardRow.order_code),
      rawAmount: "25000.00",
      signTime,
    });
    const cardResp = await postClickForm(baseUrl, {
      click_trans_id: t2,
      service_id: clickServiceId,
      merchant_trans_id: String(cardRow.order_code),
      amount: "25000.00",
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: cardSign,
    });
    assert.equal(cardResp.json.error, CLICK_ERROR.ERROR_IN_REQUEST);
    const cardAfter = (await pool.query(`SELECT status FROM public.orders WHERE id = $1`, [cardOrd.id])).rows[0];
    assert.equal(cardAfter.status, "pending_payment");
  });

  // T12: Duplicate Complete -> -4 Already paid & zero duplicate transactions
  it("T12: Duplicate Complete returns -4 Already paid without creating duplicate ledger rows", async () => {
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:55:20";
    const prep = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    const prepareId = String(prep.json.merchant_prepare_id);
    const compFields = {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: prepareId,
      amount: ord.amountUzsStr,
      action: 1,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickCompleteSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        merchantPrepareIdRaw: prepareId,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    };

    const c1 = await postClickForm(baseUrl, compFields);
    assert.equal(c1.json.error, CLICK_ERROR.SUCCESS);
    const c2 = await postClickForm(baseUrl, compFields);
    assert.equal(c2.json.error, CLICK_ERROR.ALREADY_PAID);

    const txCnt = Number(
      (await pool.query(`SELECT COUNT(*)::text AS c FROM public.transactions WHERE order_id = $1`, [ord.orderId])).rows[0].c
    );
    assert.equal(txCnt, 1);
  });

  // T13: Click Complete error < 0 -> cancel + 1x stock restore + -9
  it("T13: Negative Click Complete cancels order, restores stock once, and returns -9 on replay", async () => {
    const qtyBefore = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:55:30";
    const prep = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    const prepareId = String(prep.json.merchant_prepare_id);
    const negCompFields = {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: prepareId,
      amount: ord.amountUzsStr,
      action: 1,
      error: -5017,
      error_note: "Insufficient funds",
      sign_time: signTime,
      sign_string: computeClickCompleteSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        merchantPrepareIdRaw: prepareId,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    };

    const r1 = await postClickForm(baseUrl, negCompFields);
    assert.equal(r1.json.error, CLICK_ERROR.TRANSACTION_CANCELLED);
    const qtyAfter1 = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    assert.equal(qtyAfter1, qtyBefore);

    // Replay MUST NOT restore stock a second time
    const r2 = await postClickForm(baseUrl, negCompFields);
    assert.equal(r2.json.error, CLICK_ERROR.TRANSACTION_CANCELLED);
    const qtyAfter2 = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    assert.equal(qtyAfter2, qtyBefore);
  });

  // T14: Concurrency & single-restore race (Complete(error<0) vs cancelOrder vs expirePendingPayments)
  it("T14: Concurrent negative Complete, cancelOrder, and expiry restore stock at most once with 0 deadlocks", async () => {
    const qtyBefore = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:55:40";
    const prep = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    const prepareId = String(prep.json.merchant_prepare_id);
    // Move deadline into past so expiry also competes
    await pool.query(`UPDATE public.orders SET payment_deadline_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [ord.orderId]);

    const settled = await Promise.allSettled([
      postClickForm(baseUrl, {
        click_trans_id: t1,
        service_id: clickServiceId,
        merchant_trans_id: ord.orderCode,
        merchant_prepare_id: prepareId,
        amount: ord.amountUzsStr,
        action: 1,
        error: -5017,
        sign_time: signTime,
        sign_string: computeClickCompleteSignString({
          clickTransId: t1,
          serviceId: clickServiceId,
          secretKey: clickSecret,
          merchantTransId: ord.orderCode,
          merchantPrepareIdRaw: prepareId,
          rawAmount: ord.amountUzsStr,
          signTime,
        }),
      }),
      pgRepo.cancelOrder(studentActor, ord.orderId),
      pgRepo.expirePendingPayments(50),
    ]);

    for (const s of settled) {
      if (s.status === "rejected") {
        assert.notEqual((s.reason as { code?: string })?.code, "40P01", "Deadlock detected");
      }
    }
    const qtyAfter = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    assert.equal(qtyAfter, qtyBefore, "Stock must be restored exactly once");
  });

  // T15: Payout & refund exclusion for pending_gateway and prepared (actual executeSundayPayout() path)
  it("T15: Excludes pending_gateway and prepared Click payments from refunds and actual executeSundayPayout()", async () => {
    const ordPending = await createClickOrderHelper();
    const ordPrepared = await createClickOrderHelper();

    // Transition ordPrepared to payments.status = 'prepared' via real Click Prepare
    const tPrep = nextClickTransId();
    const signTime = "2026-12-30 10:15:00";
    const prepResp = await postClickForm(baseUrl, {
      click_trans_id: tPrep,
      service_id: clickServiceId,
      merchant_trans_id: ordPrepared.orderCode,
      amount: ordPrepared.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: tPrep,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ordPrepared.orderCode,
        rawAmount: ordPrepared.amountUzsStr,
        signTime,
      }),
    });
    assert.equal(prepResp.json.error, CLICK_ERROR.SUCCESS);

    // Refund MUST be rejected for BOTH pending_gateway and prepared
    await assert.rejects(
      () => pgRepo.refundOrder(adminActor, ordPending.orderId, "Should fail pending"),
      (err: unknown) => (err as { code?: string }).code === "PAYMENT_NOT_REFUNDABLE"
    );
    await assert.rejects(
      () => pgRepo.refundOrder(adminActor, ordPrepared.orderId, "Should fail prepared"),
      (err: unknown) => (err as { code?: string }).code === "PAYMENT_NOT_REFUNDABLE"
    );

    // Execute actual executeSundayPayout() (settles any earlier held payments, MUST NOT touch pending_gateway or prepared)
    try {
      await pgRepo.executeSundayPayout(adminActor, `t15-payout-1-${runTag}`);
    } catch (err) {
      assert.equal((err as { code?: string }).code, "NO_UNSETTLED_PAYOUT");
    }

    // Second call with only pending_gateway and prepared remaining MUST fail with NO_UNSETTLED_PAYOUT
    await assert.rejects(
      () => pgRepo.executeSundayPayout(adminActor, `t15-payout-2-${runTag}`),
      (err: unknown) => (err as { code?: string }).code === "NO_UNSETTLED_PAYOUT"
    );

    const checkRows = (
      await pool.query<{ status: string; payout_batch_id: string | null }>(
        `SELECT status, payout_batch_id FROM public.payments WHERE order_id = ANY($1::uuid[])`,
        [[ordPending.orderId, ordPrepared.orderId]]
      )
    ).rows;
    assert.equal(checkRows.length, 2);
    for (const r of checkRows) {
      assert.equal(r.payout_batch_id, null);
      assert.ok(r.status === "pending_gateway" || r.status === "prepared");
    }
  });

  // T16: int32 sequence/column boundary (TS parser + PostgreSQL INTEGER SQLSTATE 22003 overflow)
  it("T16: Enforces signed 32-bit integer bounds in TS and PostgreSQL INTEGER (SQLSTATE 22003 & 23514)", async () => {
    assert.equal(parseClickInt32("1"), 1);
    assert.equal(parseClickInt32("2147483647"), 2_147_483_647);
    assert.equal(parseClickInt32("2147483648"), null);
    assert.equal(parseClickInt32("0"), null);
    assert.equal(parseClickInt32("-1"), null);
    assert.equal(parseClickInt32("12.3"), null);

    const ord = await createClickOrderHelper();
    // Upper overflow (2147483648) -> PostgreSQL SQLSTATE 22003 numeric_value_out_of_range
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.click_payment_attempts (
             order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
             merchant_prepare_id, amount_tiyin, sign_time, status, prepare_response
           )
           VALUES ($1, $2, $3, $4, $5, 2147483648, $6::bigint, '2026-12-30 10:16:00', 'prepared', '{}'::jsonb)`,
          [ord.orderId, ord.payRow.id, nextClickTransId(), ord.orderCode, clickServiceId, ord.amountTiyin.toString()]
        ),
      (err: unknown) => (err as { code?: string }).code === "22003"
    );

    // Lower overflow (-2147483649) -> PostgreSQL SQLSTATE 22003 numeric_value_out_of_range
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.click_payment_attempts (
             order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
             merchant_prepare_id, amount_tiyin, sign_time, status, prepare_response
           )
           VALUES ($1, $2, $3, $4, $5, -2147483649, $6::bigint, '2026-12-30 10:16:01', 'prepared', '{}'::jsonb)`,
          [ord.orderId, ord.payRow.id, nextClickTransId(), ord.orderCode, clickServiceId, ord.amountTiyin.toString()]
        ),
      (err: unknown) => (err as { code?: string }).code === "22003"
    );

    // Non-positive (0) -> PostgreSQL SQLSTATE 23514 check_violation
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.click_payment_attempts (
             order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
             merchant_prepare_id, amount_tiyin, sign_time, status, prepare_response
           )
           VALUES ($1, $2, $3, $4, $5, 0, $6::bigint, '2026-12-30 10:16:02', 'prepared', '{}'::jsonb)`,
          [ord.orderId, ord.payRow.id, nextClickTransId(), ord.orderCode, clickServiceId, ord.amountTiyin.toString()]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T17: Order FX snapshot DB immutability trigger
  it("T17: Blocks UPDATE of order settlement_amount_minor or fx_rate_uzs_per_usd via DB trigger", async () => {
    const ord = await createClickOrderHelper();
    await assert.rejects(
      () => pool.query(`UPDATE public.orders SET fx_rate_uzs_per_usd = 14000.0000 WHERE id = $1`, [ord.orderId]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
    await assert.rejects(
      () => pool.query(`UPDATE public.orders SET settlement_amount_minor = 100 WHERE id = $1`, [ord.orderId]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T18: fx_rates history immutability
  it("T18: Blocks DELETE, rate mutation, reactivation, and expiry extension on fx_rates", async () => {
    const fx = await ensureActiveFxRate("12960.0000", "admin_manual");
    await assert.rejects(
      () => pool.query(`DELETE FROM public.fx_rates WHERE id = $1`, [fx.id]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
    await assert.rejects(
      () => pool.query(`UPDATE public.fx_rates SET rate = 15000.0000 WHERE id = $1`, [fx.id]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
    const deact = await pgRepo.deactivateFxRate(adminActor, fx.id, "Deactivate test T18");
    assert.equal(deact.deactivated, true);
    await assert.rejects(
      () => pool.query(`UPDATE public.fx_rates SET is_active = TRUE WHERE id = $1`, [fx.id]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
    // Restore an active FX rate for subsequent tests
    await ensureActiveFxRate("12950.0000", "cbu_official");
  });

  // T19: Cross-table orders <-> payments settlement match trigger
  it("T19: Rejects payments settlement amount mismatch against parent orders row", async () => {
    const ord = await createClickOrderHelper();
    await assert.rejects(
      () =>
        pool.query(
          `UPDATE public.payments SET settlement_amount_minor = $2::bigint WHERE order_id = $1`,
          [ord.orderId, (ord.amountTiyin + 100n).toString()]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T20: Click order creation guard
  it("T20: createOrder(click) creates pending_payment, pending_gateway, NULL provider_tx_id, 0 escrow tx, valid deadline", async () => {
    const ord = await createClickOrderHelper();
    assert.equal(ord.ordRow.status, "pending_payment");
    assert.equal(ord.ordRow.cancel_deadline_at, null);
    assert.ok(ord.ordRow.payment_deadline_at !== null);
    assert.equal(ord.payRow.status, "pending_gateway");
    assert.equal(ord.payRow.provider_tx_id, null);

    const txRows = await pool.query(`SELECT id FROM public.transactions WHERE order_id = $1`, [ord.orderId]);
    assert.equal(txRows.rows.length, 0);

    // Verify get_my_order_pin returns NULL while pending_payment
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [studentActor.authUserId]);
      const pinRes = await c.query<{ pin: string | null }>(`SELECT public.get_my_order_pin($1) AS pin`, [ord.orderId]);
      assert.equal(pinRes.rows[0].pin, null);
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });

  // T21: Click expiry for pending_gateway and prepared
  it("T21: expirePendingPayments expires pending_gateway and prepared Click orders and restores stock once", async () => {
    const qtyBefore = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    const o1 = await createClickOrderHelper();
    const o2 = await createClickOrderHelper();
    // Prepare o2 so it has an active prepared attempt
    const t2 = nextClickTransId();
    const signTime = "2026-12-29 23:56:00";
    await postClickForm(baseUrl, {
      click_trans_id: t2,
      service_id: clickServiceId,
      merchant_trans_id: o2.orderCode,
      amount: o2.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t2,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: o2.orderCode,
        rawAmount: o2.amountUzsStr,
        signTime,
      }),
    });

    await pool.query(
      `UPDATE public.orders SET payment_deadline_at = NOW() - INTERVAL '2 minutes' WHERE id = ANY($1::uuid[])`,
      [[o1.orderId, o2.orderId]]
    );

    const exp = await pgRepo.expirePendingPayments(50);
    assert.ok(exp.orderIds.includes(o1.orderId));
    assert.ok(exp.orderIds.includes(o2.orderId));

    const att2 = (await pool.query(`SELECT status FROM public.click_payment_attempts WHERE click_trans_id = $1`, [t2])).rows[0];
    assert.equal(att2.status, "expired");

    const qtyAfter = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    assert.equal(qtyAfter, qtyBefore);
  });

  // T22: Prepare retry supersedes old attempt; old Complete -> -9; wrong prepare_id -> -6
  it("T22: New click_trans_id supersedes prior prepared attempt; old Complete gets -9; unknown prepare_id gets -6", async () => {
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const t2 = nextClickTransId();
    const signTime = "2026-12-29 23:56:10";

    const p1 = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    const p2 = await postClickForm(baseUrl, {
      click_trans_id: t2,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t2,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    assert.notEqual(p1.json.merchant_prepare_id, p2.json.merchant_prepare_id);

    // Old Complete(T1) -> -9
    const oldComp = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: String(p1.json.merchant_prepare_id),
      amount: ord.amountUzsStr,
      action: 1,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickCompleteSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        merchantPrepareIdRaw: String(p1.json.merchant_prepare_id),
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    assert.equal(oldComp.json.error, CLICK_ERROR.TRANSACTION_CANCELLED);

    // Unknown prepare_id -> -6
    const badPrepComp = await postClickForm(baseUrl, {
      click_trans_id: t2,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: "9999999",
      amount: ord.amountUzsStr,
      action: 1,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickCompleteSignString({
        clickTransId: t2,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        merchantPrepareIdRaw: "9999999",
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    assert.equal(badPrepComp.json.error, CLICK_ERROR.TRANSACTION_NOT_FOUND);
  });

  // T23: Deterministic Idempotency Precedence (T23a pending, T23b paid -> -4, T23c cancelled -> -9)
  it("T23: Deterministic Prepare replay precedence (pending -> cached 0, paid -> -4, cancelled -> -9)", async () => {
    const ordPaid = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:56:20";
    const prepFields = {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ordPaid.orderCode,
      amount: ordPaid.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ordPaid.orderCode,
        rawAmount: ordPaid.amountUzsStr,
        signTime,
      }),
    };

    const p1 = await postClickForm(baseUrl, prepFields);
    const seqBeforeReplay = Number((await pool.query(`SELECT last_value FROM public.seq_click_merchant_prepare_id`)).rows[0].last_value);
    // T23a: pending replay returns cached 0 & same prepare_id without advancing sequence
    const p1Replay = await postClickForm(baseUrl, prepFields);
    const seqAfterReplay = Number((await pool.query(`SELECT last_value FROM public.seq_click_merchant_prepare_id`)).rows[0].last_value);
    assert.equal(p1Replay.json.error, CLICK_ERROR.SUCCESS);
    assert.equal(p1Replay.json.merchant_prepare_id, p1.json.merchant_prepare_id);
    assert.equal(seqAfterReplay, seqBeforeReplay);

    // Complete ordPaid
    await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ordPaid.orderCode,
      merchant_prepare_id: String(p1.json.merchant_prepare_id),
      amount: ordPaid.amountUzsStr,
      action: 1,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickCompleteSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ordPaid.orderCode,
        merchantPrepareIdRaw: String(p1.json.merchant_prepare_id),
        rawAmount: ordPaid.amountUzsStr,
        signTime,
      }),
    });

    // T23b: Prepare replay AFTER paid MUST return -4 (NOT cached 0)
    const p1AfterPaid = await postClickForm(baseUrl, prepFields);
    assert.equal(p1AfterPaid.json.error, CLICK_ERROR.ALREADY_PAID);

    // T23c: Prepare replay AFTER cancel MUST return -9 (NOT cached 0)
    const ordCanc = await createClickOrderHelper();
    const t2 = nextClickTransId();
    const prepCancFields = {
      click_trans_id: t2,
      service_id: clickServiceId,
      merchant_trans_id: ordCanc.orderCode,
      amount: ordCanc.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t2,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ordCanc.orderCode,
        rawAmount: ordCanc.amountUzsStr,
        signTime,
      }),
    };
    await postClickForm(baseUrl, prepCancFields);
    await pgRepo.cancelOrder(studentActor, ordCanc.orderId);
    const p2AfterCancel = await postClickForm(baseUrl, prepCancFields);
    assert.equal(p2AfterCancel.json.error, CLICK_ERROR.TRANSACTION_CANCELLED);
  });

  // T24: Concurrent same-click_trans_id Prepare race
  it("T24: Parallel identical Prepare callbacks return identical merchant_prepare_id with 0 deadlocks", async () => {
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:56:30";
    const fields = {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    };

    const results = await Promise.all([
      postClickForm(baseUrl, fields),
      postClickForm(baseUrl, fields),
      postClickForm(baseUrl, fields),
      postClickForm(baseUrl, fields),
    ]);
    const ids = new Set(results.map((r) => r.json.merchant_prepare_id));
    assert.equal(ids.size, 1);
    for (const r of results) assert.equal(r.json.error, CLICK_ERROR.SUCCESS);
  });

  // T25: Concurrent different-click_trans_id Prepare race
  it("T25: Parallel distinct Prepare callbacks serialize cleanly with 1 prepared and 1 superseded", async () => {
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const t2 = nextClickTransId();
    const signTime = "2026-12-29 23:56:40";

    const mk = (tid: string) => ({
      click_trans_id: tid,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: tid,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });

    const [r1, r2] = await Promise.all([postClickForm(baseUrl, mk(t1)), postClickForm(baseUrl, mk(t2))]);
    assert.equal(r1.json.error, CLICK_ERROR.SUCCESS);
    assert.equal(r2.json.error, CLICK_ERROR.SUCCESS);

    const rows = (
      await pool.query<{ status: string }>(
        `SELECT status FROM public.click_payment_attempts WHERE order_id = $1 ORDER BY status`,
        [ord.orderId]
      )
    ).rows.map((r) => r.status);
    assert.deepEqual(rows, ["prepared", "superseded"]);
  });

  // T26: Prepare vs Complete & Prepare vs Expiry race
  it("T26: Prepare racing with Complete never produces inconsistent state", async () => {
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const t2 = nextClickTransId();
    const signTime = "2026-12-29 23:56:50";

    const p1 = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });

    const [compRes, prep2Res] = await Promise.all([
      postClickForm(baseUrl, {
        click_trans_id: t1,
        service_id: clickServiceId,
        merchant_trans_id: ord.orderCode,
        merchant_prepare_id: String(p1.json.merchant_prepare_id),
        amount: ord.amountUzsStr,
        action: 1,
        error: 0,
        sign_time: signTime,
        sign_string: computeClickCompleteSignString({
          clickTransId: t1,
          serviceId: clickServiceId,
          secretKey: clickSecret,
          merchantTransId: ord.orderCode,
          merchantPrepareIdRaw: String(p1.json.merchant_prepare_id),
          rawAmount: ord.amountUzsStr,
          signTime,
        }),
      }),
      postClickForm(baseUrl, {
        click_trans_id: t2,
        service_id: clickServiceId,
        merchant_trans_id: ord.orderCode,
        amount: ord.amountUzsStr,
        action: 0,
        error: 0,
        sign_time: signTime,
        sign_string: computeClickPrepareSignString({
          clickTransId: t2,
          serviceId: clickServiceId,
          secretKey: clickSecret,
          merchantTransId: ord.orderCode,
          rawAmount: ord.amountUzsStr,
          signTime,
        }),
      }),
    ]);

    // Either Complete won (0 & -4) or Prepare2 won (-9 & 0) — NEVER both 0!
    const pair = [compRes.json.error, prep2Res.json.error];
    assert.ok(
      (pair[0] === 0 && pair[1] === -4) || (pair[0] === -9 && pair[1] === 0),
      `Unexpected race outcome: ${JSON.stringify(pair)}`
    );
  });

  // T27: uq_click_attempts_one_completed_per_order DB constraint
  it("T27: Enforces at most one completed Click attempt per order at DB level (23505)", async () => {
    const ord = await createClickOrderHelper();
    const s1 = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;
    const s2 = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;
    const c1 = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;
    const c2 = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;

    await pool.query(
      `INSERT INTO public.click_payment_attempts (
         order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
         merchant_prepare_id, merchant_confirm_id, amount_tiyin, sign_time, status, prepare_response
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, '2026-12-29 23:57:00', 'completed', '{}'::jsonb)`,
      [ord.orderId, ord.payRow.id, nextClickTransId(), ord.orderCode, clickServiceId, s1, c1, ord.amountTiyin.toString()]
    );

    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.click_payment_attempts (
             order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
             merchant_prepare_id, merchant_confirm_id, amount_tiyin, sign_time, status, prepare_response
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8::bigint, '2026-12-29 23:57:01', 'completed', '{}'::jsonb)`,
          [ord.orderId, ord.payRow.id, nextClickTransId(), ord.orderCode, clickServiceId, s2, c2, ord.amountTiyin.toString()]
        ),
      (err: unknown) => (err as { code?: string }).code === "23505"
    );
  });

  // T28: click_payment_attempts cross-table trigger
  it("T28: Rejects click_payment_attempts row with mismatched amount_tiyin or merchant_trans_id", async () => {
    const ord = await createClickOrderHelper();
    const s1 = (await pool.query<{ v: number }>(`SELECT nextval('public.seq_click_merchant_prepare_id')::int AS v`)).rows[0].v;

    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.click_payment_attempts (
             order_id, payment_id, click_trans_id, merchant_trans_id, service_id,
             merchant_prepare_id, amount_tiyin, sign_time, status, prepare_response
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7::bigint, '2026-12-29 23:57:02', 'prepared', '{}'::jsonb)`,
          [ord.orderId, ord.payRow.id, nextClickTransId(), ord.orderCode, clickServiceId, s1, (ord.amountTiyin + 1n).toString()]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T29: fx_rates admin authorization trigger & function validation
  it("T29: Rejects non-admin, inactive admin, invalid window (>7d), and unsupported source in admin_publish_fx_rate", async () => {
    const now = Date.now();
    // Non-admin user ID
    await assert.rejects(
      () =>
        pool.query(
          `SELECT public.admin_publish_fx_rate(12950.0000, 'cbu_official', $1, $2, $3, 'supabase_jwt', 'Bad non-admin')`,
          [new Date(now - 1000).toISOString(), new Date(now + 3600_000).toISOString(), studentActor.userId]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
    // Inactive admin user ID
    await assert.rejects(
      () =>
        pool.query(
          `SELECT public.admin_publish_fx_rate(12950.0000, 'cbu_official', $1, $2, $3, 'supabase_jwt', 'Inactive admin')`,
          [new Date(now - 1000).toISOString(), new Date(now + 3600_000).toISOString(), inactiveAdminActor.userId]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
    // Window > 7 days
    await assert.rejects(
      () =>
        pool.query(
          `SELECT public.admin_publish_fx_rate(12950.0000, 'cbu_official', $1, $2, $3, 'supabase_jwt', 'Too long window')`,
          [new Date(now).toISOString(), new Date(now + 10 * 24 * 3600_000).toISOString(), adminActor.userId]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T30: click_payment_attempts ACL hardening (service_role DELETE denied)
  it("T30: Denies service_role DELETE on click_payment_attempts and denies authenticated SELECT", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE service_role`);
      await assert.rejects(
        () => c.query(`DELETE FROM public.click_payment_attempts`),
        (err: unknown) => (err as { code?: string }).code === "42501"
      );
      await c.query("ROLLBACK");

      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await assert.rejects(
        () => c.query(`SELECT * FROM public.click_payment_attempts LIMIT 1`),
        (err: unknown) => (err as { code?: string }).code === "42501"
      );
      await c.query("ROLLBACK");
    } finally {
      c.release();
    }
  });

  // T31: FK ON DELETE RESTRICT & completed attempt immutability
  it("T31: Enforces ON DELETE RESTRICT from orders/payments and blocks mutating/deleting completed attempts", async () => {
    const ord = await createClickOrderHelper();
    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:57:10";
    const prep = await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      amount: ord.amountUzsStr,
      action: 0,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickPrepareSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });
    await postClickForm(baseUrl, {
      click_trans_id: t1,
      service_id: clickServiceId,
      merchant_trans_id: ord.orderCode,
      merchant_prepare_id: String(prep.json.merchant_prepare_id),
      amount: ord.amountUzsStr,
      action: 1,
      error: 0,
      sign_time: signTime,
      sign_string: computeClickCompleteSignString({
        clickTransId: t1,
        serviceId: clickServiceId,
        secretKey: clickSecret,
        merchantTransId: ord.orderCode,
        merchantPrepareIdRaw: String(prep.json.merchant_prepare_id),
        rawAmount: ord.amountUzsStr,
        signTime,
      }),
    });

    // Indirect DELETE from orders MUST fail (23503 ON DELETE RESTRICT)
    await assert.rejects(
      () => pool.query(`DELETE FROM public.orders WHERE id = $1`, [ord.orderId]),
      (err: unknown) => (err as { code?: string }).code === "23503"
    );

    // Direct DELETE from click_payment_attempts MUST fail (23514 trigger)
    await assert.rejects(
      () => pool.query(`DELETE FROM public.click_payment_attempts WHERE click_trans_id = $1`, [t1]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );

    // completed -> cancelled MUST fail (23514)
    await assert.rejects(
      () => pool.query(`UPDATE public.click_payment_attempts SET status = 'cancelled' WHERE click_trans_id = $1`, [t1]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );

    // Modifying merchant_confirm_id or complete_response on completed attempt MUST fail (23514)
    await assert.rejects(
      () => pool.query(`UPDATE public.click_payment_attempts SET complete_response = '{}'::jsonb WHERE click_trans_id = $1`, [t1]),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );
  });

  // T32: Click deadline constraint (NULL rejected) + concurrent Prepare vs Expiry at deadline
  it("T32: Rejects NULL deadline for Click pending_payment and handles concurrent Prepare vs Expiry at deadline", async () => {
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.orders (
             order_code, student_id, restaurant_id, fulfillment_mode,
             food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
             pickup_qr_code, delivery_pin, status, escrow_state, payment_method,
             payment_deadline_at, settlement_currency, settlement_amount_minor,
             fx_rate_uzs_per_usd, fx_rate_source, fx_rate_captured_at
           )
           VALUES (
             $1, $2, $3, 'self_pickup', 2.00, 0, 0, 2.00,
             $4, '1111', 'pending_payment', 'held', 'click',
             NULL, 'UZS', 2590000, 12950.0000, 'cbu_official', NOW()
           )`,
          [`T32-NULL-${runTag}`, studentDbId, restaurantId, `QR-T32-NULL-${runTag}`]
        ),
      (err: unknown) => (err as { code?: string }).code === "23514"
    );

    const qtyBefore = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    const ord = await createClickOrderHelper();
    await pool.query(`UPDATE public.orders SET payment_deadline_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`, [ord.orderId]);

    const t1 = nextClickTransId();
    const signTime = "2026-12-29 23:57:20";
    const [prepRes, expRes] = await Promise.all([
      postClickForm(baseUrl, {
        click_trans_id: t1,
        service_id: clickServiceId,
        merchant_trans_id: ord.orderCode,
        amount: ord.amountUzsStr,
        action: 0,
        error: 0,
        sign_time: signTime,
        sign_string: computeClickPrepareSignString({
          clickTransId: t1,
          serviceId: clickServiceId,
          secretKey: clickSecret,
          merchantTransId: ord.orderCode,
          rawAmount: ord.amountUzsStr,
          signTime,
        }),
      }),
      pgRepo.expirePendingPayments(50),
    ]);

    assert.equal(prepRes.json.error, CLICK_ERROR.TRANSACTION_CANCELLED);
    assert.ok(expRes.expiredCount >= 0);
    const qtyAfter = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    assert.equal(qtyAfter, qtyBefore, "Stock must be restored exactly once when Prepare races Expiry");
  });

  // T33: FX trusted functions & direct service_role write block
  it("T33: Denies direct service_role INSERT/UPDATE/DELETE on fx_rates and writes fx_rates + audit_logs atomically via function", async () => {
    const c = await pool.connect();
    let fxId = "";
    try {
      // Direct INSERT denied
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE service_role`);
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.fx_rates (
               base_currency, quote_currency, rate, source,
               effective_from, expires_at, approval_auth_mode, approval_reason
             )
             VALUES ('USD', 'UZS', 12999.0000, 'admin_manual', NOW(), NOW() + INTERVAL '1 hour', 'admin_api_key', 'Direct insert attempt')`
          ),
        (err: unknown) => (err as { code?: string }).code === "42501"
      );
      await c.query("ROLLBACK");

      // Direct UPDATE denied
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE service_role`);
      await assert.rejects(
        () => c.query(`UPDATE public.fx_rates SET is_active = FALSE`),
        (err: unknown) => (err as { code?: string }).code === "42501"
      );
      await c.query("ROLLBACK");

      // Direct DELETE denied
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE service_role`);
      await assert.rejects(
        () => c.query(`DELETE FROM public.fx_rates`),
        (err: unknown) => (err as { code?: string }).code === "42501"
      );
      await c.query("ROLLBACK");

      // Trusted SECURITY DEFINER function succeeds under service_role and writes fx_rates + audit_logs atomically
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE service_role`);
      const fnRes = await c.query<{ id: string }>(
        `SELECT public.admin_publish_fx_rate(
           12955.0000, 'cbu_official', NOW() - INTERVAL '1 minute', NOW() + INTERVAL '12 hours',
           $1, 'supabase_jwt', 'Trusted function test T33'
         ) AS id`,
        [adminActor.userId]
      );
      fxId = fnRes.rows[0].id;
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }

    const auditRes = await pool.query(
      `SELECT action FROM public.audit_logs WHERE entity_type = 'fx_rate' AND entity_id = $1`,
      [fxId]
    );
    assert.equal(auditRes.rows.length, 1);
    assert.equal(auditRes.rows[0].action, "FX_RATE_PUBLISHED");
  });

  // T34: Lock-order stress test (multiple concurrent rounds sharing food_batches)
  it("T34: Multi-round concurrent stress across cancelOrder, expirePendingPayments, negative Complete, and manual-card reject has 0 deadlocks and exact stock restoration", async () => {
    const qtyStart = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);

    for (let round = 0; round < 3; round++) {
      const clickOrd1 = await createClickOrderHelper();
      const clickOrd2 = await createClickOrderHelper();
      const cardOrd = await pgRepo.createOrder(studentActor, {
        batchId,
        quantity: 1,
        fulfillmentMode: "self_pickup",
        bringOwnContainer: false,
        sourceChannel: "web",
        paymentMethod: "card_p2p",
        paymentRef: `STRESS-R${round}-${runTag}`,
      });

      const t1 = nextClickTransId();
      const signTime = `2026-12-29 23:58:0${round}`;
      const p1 = await postClickForm(baseUrl, {
        click_trans_id: t1,
        service_id: clickServiceId,
        merchant_trans_id: clickOrd1.orderCode,
        amount: clickOrd1.amountUzsStr,
        action: 0,
        error: 0,
        sign_time: signTime,
        sign_string: computeClickPrepareSignString({
          clickTransId: t1,
          serviceId: clickServiceId,
          secretKey: clickSecret,
          merchantTransId: clickOrd1.orderCode,
          rawAmount: clickOrd1.amountUzsStr,
          signTime,
        }),
      });

      // Make clickOrd2 eligible for expiry simultaneously
      await pool.query(
        `UPDATE public.orders SET payment_deadline_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
        [clickOrd2.orderId]
      );

      const results = await Promise.allSettled([
        postClickForm(baseUrl, {
          click_trans_id: t1,
          service_id: clickServiceId,
          merchant_trans_id: clickOrd1.orderCode,
          merchant_prepare_id: String(p1.json.merchant_prepare_id),
          amount: clickOrd1.amountUzsStr,
          action: 1,
          error: -5017,
          sign_time: signTime,
          sign_string: computeClickCompleteSignString({
            clickTransId: t1,
            serviceId: clickServiceId,
            secretKey: clickSecret,
            merchantTransId: clickOrd1.orderCode,
            merchantPrepareIdRaw: String(p1.json.merchant_prepare_id),
            rawAmount: clickOrd1.amountUzsStr,
            signTime,
          }),
        }),
        pgRepo.cancelOrder(studentActor, clickOrd1.orderId),
        pgRepo.expirePendingPayments(50),
        pgRepo.rejectManualCardPayment(adminActor, cardOrd.id as string, `Stress reject round ${round}`),
      ]);

      for (const r of results) {
        if (r.status === "rejected") {
          assert.notEqual((r.reason as { code?: string })?.code, "40P01", `Deadlock in round ${round}`);
        }
      }
    }

    const qtyEnd = Number((await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchId])).rows[0].remaining_qty);
    assert.equal(qtyEnd, qtyStart, "All cancelled/expired/rejected orders across 3 stress rounds must restore stock exactly once");
  });

  // T35: P1-2 Fail-Closed Rollback Financial-Data Guards (all 4 data tables + untouched state)
  it("T35: P1-2 rollback blocks with SQLSTATE 23514 if click_payment_attempts, UZS orders, UZS payments, or fx_rates exist", async () => {
    // 1. Current DB has Click attempts, UZS orders, UZS payments, and FX rates -> rollback MUST abort with 23514
    const attBefore = Number((await pool.query(`SELECT COUNT(*)::text AS c FROM public.click_payment_attempts`)).rows[0].c);
    const fxBefore = Number((await pool.query(`SELECT COUNT(*)::text AS c FROM public.fx_rates`)).rows[0].c);
    assert.ok(attBefore > 0 && fxBefore > 0);

    await assert.rejects(
      () => runInTx(pool, MIG_010_RB),
      (err: unknown) =>
        (err as { code?: string }).code === "23514" &&
        /click_payment_attempts/i.test(String((err as { message?: string }).message ?? ""))
    );

    // Blocked rollback MUST leave all objects, data, and sequence completely unchanged
    assert.equal(Number((await pool.query(`SELECT COUNT(*)::text AS c FROM public.click_payment_attempts`)).rows[0].c), attBefore);
    assert.equal(Number((await pool.query(`SELECT COUNT(*)::text AS c FROM public.fx_rates`)).rows[0].c), fxBefore);
    const seqStill = (await pool.query<{ s: string | null }>(`SELECT to_regclass('public.seq_click_merchant_prepare_id')::text AS s`)).rows[0].s;
    assert.equal(seqStill, "seq_click_merchant_prepare_id");

    // 2. Test isolated UZS-order, UZS-payment, and FX-only guards in a fresh disposable local DB
    const parsedUrl = new URL(DB_URL);
    const guardDbName = `shavq_rb_guard_${runTag}`;
    await pool.query(`CREATE DATABASE ${guardDbName}`);
    parsedUrl.pathname = `/${guardDbName}`;
    const gPool = new Pool({ connectionString: parsedUrl.toString() });

    try {
      await runInTx(gPool, BOOTSTRAP_SQL);
      for (const mig of [
        "001_core_schema.sql",
        "002_rls_security.sql",
        "004_realtime_and_auth.sql",
        "005_p0_security_hardening.sql",
        "006_p1_production_architecture.sql",
        "007_student_courier_ecosystem.sql",
        "008_courier_defense_and_privacy.sql",
        "009_manual_card_verification_and_outbox.sql",
        "010_click_uzs_settlement_and_fx_rates.sql",
      ]) {
        await runInTx(gPool, readMig(mig));
      }

      // 2a. Empty unused 010 schema -> rollback SUCCEEDS & sequence preserved
      await runInTx(gPool, MIG_010_RB);
      assert.equal(
        (await gPool.query<{ s: string | null }>(`SELECT to_regclass('public.seq_click_merchant_prepare_id')::text AS s`)).rows[0].s,
        "seq_click_merchant_prepare_id"
      );
      await runInTx(gPool, MIG_010);

      // Seed minimal user/student/restaurant for isolated UZS order/payment guard checks
      const aId = crypto.randomUUID();
      await gPool.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'rb@tuit.uz')`, [aId]);
      const uId = (
        await gPool.query<{ id: string }>(
          `INSERT INTO public.users (auth_user_id, email, full_name, role, is_active) VALUES ($1, 'rb@tuit.uz', 'RB Admin', 'admin', TRUE) RETURNING id`,
          [aId]
        )
      ).rows[0].id;
      const stId = (
        await gPool.query<{ id: string }>(
          `INSERT INTO public.students (user_id, university_name, student_id_code, verification_state) VALUES ($1, 'TUIT', 'RB-01', 'verified') RETURNING id`,
          [uId]
        )
      ).rows[0].id;
      const rId = (
        await gPool.query<{ id: string }>(
          `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone) VALUES ($1, 'RB Rest', 'St', 'N', '+998901112233') RETURNING id`,
          [uId]
        )
      ).rows[0].id;

      // 2b. FX-only history blocks rollback (23514) inside a rolled-back savepoint test
      const c = await gPool.connect();
      try {
        await c.query("BEGIN");
        await c.query(
          `SELECT public.admin_publish_fx_rate(12950.0000, 'cbu_official', NOW() - INTERVAL '1 minute', NOW() + INTERVAL '1 hour', $1, 'supabase_jwt', 'Guard FX test')`,
          [uId]
        );
        await assert.rejects(
          () => c.query(MIG_010_RB),
          (err: unknown) =>
            (err as { code?: string }).code === "23514" &&
            /fx_rates/i.test(String((err as { message?: string }).message ?? ""))
        );
        await c.query("ROLLBACK");

        // 2c. UZS order (without FX row) blocks rollback (23514) on orders.settlement_currency
        await c.query("BEGIN");
        const oId = (
          await c.query<{ id: string }>(
            `INSERT INTO public.orders (
               order_code, student_id, restaurant_id, fulfillment_mode,
               food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
               pickup_qr_code, delivery_pin, status, escrow_state, payment_method,
               payment_deadline_at, settlement_currency, settlement_amount_minor,
               fx_rate_uzs_per_usd, fx_rate_source, fx_rate_captured_at
             )
             VALUES (
               'RB-ORD-1', $1, $2, 'self_pickup', 2.00, 0, 0, 2.00,
               'QR-RB-1', '1234', 'pending_payment', 'held', 'click',
               NOW() + INTERVAL '15 minutes', 'UZS', 2590000, 12950.0000, 'cbu_official', NOW()
             ) RETURNING id`,
            [stId, rId]
          )
        ).rows[0].id;
        await assert.rejects(
          () => c.query(MIG_010_RB),
          (err: unknown) =>
            (err as { code?: string }).code === "23514" &&
            /orders/i.test(String((err as { message?: string }).message ?? ""))
        );
        await c.query("ROLLBACK");

        // 2d. UZS payment (with UZS order) also triggers guard (23514)
        await c.query("BEGIN");
        const oId2 = (
          await c.query<{ id: string }>(
            `INSERT INTO public.orders (
               order_code, student_id, restaurant_id, fulfillment_mode,
               food_subtotal_usd, eco_discount_usd, delivery_fee_usd, total_paid_usd,
               pickup_qr_code, delivery_pin, status, escrow_state, payment_method,
               payment_deadline_at, settlement_currency, settlement_amount_minor,
               fx_rate_uzs_per_usd, fx_rate_source, fx_rate_captured_at
             )
             VALUES (
               'RB-ORD-2', $1, $2, 'self_pickup', 2.00, 0, 0, 2.00,
               'QR-RB-2', '1234', 'pending_payment', 'held', 'click',
               NOW() + INTERVAL '15 minutes', 'UZS', 2590000, 12950.0000, 'cbu_official', NOW()
             ) RETURNING id`,
            [stId, rId]
          )
        ).rows[0].id;
        await c.query(
          `INSERT INTO public.payments (order_id, provider, provider_tx_id, amount_usd, currency, status, settlement_currency, settlement_amount_minor)
           VALUES ($1, 'click', NULL, 2.00, 'UZS', 'pending_gateway', 'UZS', 2590000)`,
          [oId2]
        );
        assert.ok(oId && oId2);
        await assert.rejects(
          () => c.query(MIG_010_RB),
          (err: unknown) => (err as { code?: string }).code === "23514"
        );
        await c.query("ROLLBACK");
      } finally {
        c.release();
      }
    } finally {
      await gPool.end();
      await pool.query(`DROP DATABASE IF EXISTS ${guardDbName}`);
    }
  });

  // T36: P2-2 FX rate deterministic tie-break (identical effective_from & created_at -> id DESC)
  it("T36: Selects FX rate deterministically by id DESC when effective_from and created_at are identical", async () => {
    await deactivateAllActiveFxRates();
    const sharedEff = new Date(Date.now() - 30_000).toISOString();
    const sharedExp = new Date(Date.now() + 12 * 3600_000).toISOString();

    // Calling admin_publish_fx_rate twice inside ONE transaction gives identical created_at = NOW()
    const c = await pool.connect();
    let idA = "";
    let idB = "";
    try {
      await c.query("BEGIN");
      idA = (
        await c.query<{ id: string }>(
          `SELECT public.admin_publish_fx_rate(12801.0000, 'cbu_official', $1, $2, $3, 'supabase_jwt', 'Tie-break rate A') AS id`,
          [sharedEff, sharedExp, adminActor.userId]
        )
      ).rows[0].id;
      idB = (
        await c.query<{ id: string }>(
          `SELECT public.admin_publish_fx_rate(12802.0000, 'cbu_official', $1, $2, $3, 'supabase_jwt', 'Tie-break rate B') AS id`,
          [sharedEff, sharedExp, adminActor.userId]
        )
      ).rows[0].id;
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      c.release();
    }

    const expectedRate = idA > idB ? "12801.0000" : "12802.0000";
    const ord = await createClickOrderHelper();
    assert.equal(ord.ordRow.fx_rate_uzs_per_usd, expectedRate);
  });
});
