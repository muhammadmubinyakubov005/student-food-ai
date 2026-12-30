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
  formatManualPaymentTelegramMessage,
  sanitizeTelegramError,
  TelegramFetchFn,
} from "../src/notifications/telegram.js";
import {
  claimNextOutboxRow,
  completeOutboxRow,
  computeBackoffSeconds,
  createGracefulShutdown,
  processOutboxBatch,
  TelegramOutboxWorker,
} from "../src/notifications/telegramOutbox.js";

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
  opts: { method?: string; token?: string; body?: unknown } = {}
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const json = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: resp.status, json };
}

describe("TASK 207: P2-1 Payment Method Guard & Durable Telegram Outbox Worker (PG 17)", { skip: !DB_URL }, () => {
  let pool: Pool;
  let server: http.Server;
  let baseUrl = "";
  const runTag = crypto.randomUUID().slice(0, 8);
  const fakeBotToken = `999999:FAKE_TEST_TOKEN_${runTag}`;
  const fakeChatId = "-100999888777";
  const adminPanelUrl = "https://student-food-ai.vercel.app";

  const mockConfig = {
    enabled: true,
    botToken: fakeBotToken,
    adminChatId: fakeChatId,
    adminPanelUrl,
    timeoutMs: 1_500,
    pollIntervalMs: 5_000,
    leaseSeconds: 60,
    maxAttempts: 3,
    isConfigured: true,
  };

  let studentActor: AuthActor;
  let restId = "";
  let batchId = "";
  const createdUserIds: string[] = [];
  const createdAuthIds: string[] = [];

  before(async () => {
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

      const mkUser = async (email: string, name: string, role: AuthActor["role"]) => {
        const authId = crypto.randomUUID();
        await c.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [authId, email]);
        createdAuthIds.push(authId);
        const r = await c.query(
          `INSERT INTO public.users (auth_user_id, email, full_name, role, is_active)
           VALUES ($1, $2, $3, $4::public.user_role, TRUE) RETURNING id`,
          [authId, email, name, role]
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
          isActive: true,
          authMode: "supabase_jwt" as const,
        };
      };

      studentActor = await mkUser(`t207_s_${runTag}@test.local`, "T207 Student", "student");
      const restOwner = await mkUser(`t207_r_${runTag}@test.local`, "T207 Rest", "restaurant");

      await c.query(
        `INSERT INTO public.students (user_id, university_name, student_id_code, verification_state)
         VALUES ($1, 'TUIT', $2, 'verified')`,
        [studentActor.userId, `T207-${runTag}`]
      );
      const rIns = await c.query(
        `INSERT INTO public.restaurants (owner_user_id, name, category, address, campus_zone, phone, verification_state)
         VALUES ($1, 'T207 Kitchen', 'Uzbek', '127 Campus St', 'Zone A', '+998901119988', 'verified') RETURNING id`,
        [restOwner.userId]
      );
      restId = rIns.rows[0].id as string;
      const bIns = await c.query(
        `INSERT INTO public.food_batches (restaurant_id, title, storage_type, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, status)
         VALUES ($1, 'T207 Plov', 'hot', NOW(), NOW() + INTERVAL '3 hours', NOW() + INTERVAL '3 hours', 6.00, 3.00, 20, 20, 'active') RETURNING id`,
        [restId]
      );
      batchId = bIns.rows[0].id as string;
    } finally {
      c.release();
    }

    setTokenVerifierForTest(async (tok) => (tok === "tok-t207-s" ? studentActor : null));
    const { app } = createApp({ disableRateLimit: true });
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    setTokenVerifierForTest(null);
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (pool && createdUserIds.length > 0) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`DELETE FROM public.notification_outbox WHERE dedup_key LIKE $1 OR order_id IN (SELECT id FROM public.orders WHERE restaurant_id = $2)`, [`%${runTag}%`, restId]);
        await c.query(`DELETE FROM public.payments WHERE order_id IN (SELECT id FROM public.orders WHERE restaurant_id = $1)`, [restId]);
        await c.query(`DELETE FROM public.transactions WHERE restaurant_id = $1`, [restId]);
        await c.query(`DELETE FROM public.order_items WHERE order_id IN (SELECT id FROM public.orders WHERE restaurant_id = $1)`, [restId]);
        await c.query(`DELETE FROM public.orders WHERE restaurant_id = $1`, [restId]);
        await c.query(`DELETE FROM public.food_batches WHERE restaurant_id = $1`, [restId]);
        await c.query(`DELETE FROM public.restaurants WHERE id = $1`, [restId]);
        await c.query(`DELETE FROM public.students WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
        await c.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
        await c.query(`DELETE FROM auth.users WHERE id = ANY($1::uuid[])`, [createdAuthIds]);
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

  // --------------------------------------------------------------------------
  // P2-1: PAYMENT METHOD GUARD IN processGatewayWebhook()
  // --------------------------------------------------------------------------
  it("P2-1: Blocks Payme & Click webhooks against card_p2p orders (409 PAYMENT_METHOD_MISMATCH) with zero mutations", async () => {
    const ordRes = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-t207-s",
      body: {
        batchId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `P21-REF-${runTag}`,
        idempotencyKey: `idem-p21-${runTag}`,
      },
    });
    assert.equal(ordRes.status, 201);
    const orderCode = String(ordRes.json.orderCode);
    const orderId = String(ordRes.json.id);

    for (const provider of ["payme", "click"] as const) {
      await assert.rejects(
        () =>
          pgRepo.processGatewayWebhook(provider, {
            orderCode,
            action: "confirm",
            txId: `tx-${provider}-${runTag}`,
          }),
        (err: unknown) => {
          assert.equal((err as { statusCode?: number }).statusCode, 409);
          assert.equal((err as { code?: string }).code, "PAYMENT_METHOD_MISMATCH");
          return true;
        }
      );
    }

    const dbCheck = await pool.query(
      `SELECT o.status AS ord_status, p.status AS pay_status, p.provider
       FROM public.orders o JOIN public.payments p ON p.order_id = o.id
       WHERE o.id = $1`,
      [orderId]
    );
    assert.equal(dbCheck.rows[0].ord_status, "pending_payment");
    assert.equal(dbCheck.rows[0].pay_status, "pending_verification");
    assert.equal(dbCheck.rows[0].provider, "card_p2p");
  });

  it("P2-1: Allows matching Payme webhook and preserves idempotent replay", async () => {
    const ordRes = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-t207-s",
      body: {
        batchId,
        quantity: 1,
        paymentMethod: "payme",
        idempotencyKey: `idem-payme-${runTag}`,
      },
    });
    assert.equal(ordRes.status, 201);
    const orderCode = String(ordRes.json.orderCode);

    const first = await pgRepo.processGatewayWebhook("payme", {
      orderCode,
      action: "confirm",
      txId: `tx-ok-${runTag}`,
    });
    assert.equal(first.ok, true);
    assert.equal(first.idempotentReplay, false);

    const replay = await pgRepo.processGatewayWebhook("payme", {
      orderCode,
      action: "confirm",
      txId: `tx-ok-${runTag}`,
    });
    assert.equal(replay.ok, true);
    assert.equal(replay.idempotentReplay, true);
  });

  // --------------------------------------------------------------------------
  // TELEGRAM OUTBOX WORKER (100% MOCK HTTP — ZERO LIVE NETWORK CALLS)
  // --------------------------------------------------------------------------
  it("Telegram: Formats safe message with orderCode, amount, masked ref, status, admin URL, and warning (no secrets)", () => {
    const text = formatManualPaymentTelegramMessage(
      {
        orderCode: "SF-1234-ABC",
        amountUsd: 4.5,
        currency: "USD",
        paymentRef: "TXN-99887766",
        orderStatus: "pending_payment",
        paymentStatus: "pending_verification",
      },
      adminPanelUrl
    );
    assert.match(text, /SF-1234-ABC/);
    assert.match(text, /4\.50 USD/);
    assert.match(text, /\*\*\*\*7766/);
    assert.doesNotMatch(text, /TXN-99887766/);
    assert.match(text, /pending_payment \/ pending_verification/);
    assert.match(text, /student-food-ai\.vercel\.app/);
    assert.match(text, /tasdig'i EMAS/i);

    const scrubbed = sanitizeTelegramError(
      new Error(`Failed POST https://api.telegram.org/bot${fakeBotToken}/sendMessage Bearer eyJhbGciOi.secret.sig`),
      fakeBotToken
    );
    assert.doesNotMatch(scrubbed, new RegExp(fakeBotToken));
    assert.doesNotMatch(scrubbed, /eyJhbGciOi/);
  });

  it("Telegram: Delivers pending outbox row on HTTP 200 OK and marks status=sent with sent_at", async () => {
    await pool.query(`DELETE FROM public.notification_outbox WHERE status IN ('pending','processing')`);
    const dedup = `tg_ok_${runTag}`;
    const ins = await pool.query(
      `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
       VALUES ($1, 'telegram_admin', $2::jsonb) RETURNING id`,
      [
        dedup,
        JSON.stringify({
          orderCode: "SF-OK-1",
          amountUsd: 6.25,
          paymentRef: "PAY-SECRET-8899",
          orderStatus: "pending_payment",
          paymentStatus: "pending_verification",
        }),
      ]
    );
    const id = ins.rows[0].id as string;

    let capturedBody = "";
    const mockFetch: TelegramFetchFn = async (_url, init) => {
      capturedBody = init.body;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const res = await processOutboxBatch({ pool, fetchFn: mockFetch, configOverride: mockConfig });
    assert.equal(res.claimed, 1);
    assert.equal(res.sent, 1);
    assert.match(capturedBody, /SF-OK-1/);
    assert.match(capturedBody, /\*\*\*\*8899/);
    assert.doesNotMatch(capturedBody, /PAY-SECRET-8899/);

    const row = (await pool.query(`SELECT status, sent_at, locked_until FROM public.notification_outbox WHERE id = $1`, [id])).rows[0];
    assert.equal(row.status, "sent");
    assert.ok(row.sent_at);
    assert.equal(row.locked_until, null);
  });

  it("Telegram: Retries HTTP 5xx & timeout with exponential backoff, moves to dead_letter at maxAttempts, and dead-letters 4xx immediately without leaking token", async () => {
    assert.equal(computeBackoffSeconds(1), 5);
    assert.equal(computeBackoffSeconds(2), 10);
    assert.equal(computeBackoffSeconds(3), 20);

    const loggedLines: string[] = [];
    const mockLogger = {
      warn: (msg: string) => loggedLines.push(msg),
      error: (msg: string) => loggedLines.push(msg),
    };

    // 1. HTTP 503 -> retry -> timeout -> retry -> HTTP 500 -> dead_letter (maxAttempts=3)
    const id5xx = (
      await pool.query(
        `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
         VALUES ($1, 'telegram_admin', '{"orderCode":"SF-5XX","amountUsd":3}'::jsonb) RETURNING id`,
        [`tg_5xx_${runTag}`]
      )
    ).rows[0].id as string;

    const mock503: TelegramFetchFn = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const r1 = await processOutboxBatch({ pool, fetchFn: mock503, configOverride: mockConfig, logger: mockLogger });
    assert.equal(r1.retried, 1);
    let st = (await pool.query(`SELECT status, attempts, next_attempt_at > NOW() AS future_retry FROM public.notification_outbox WHERE id = $1`, [id5xx])).rows[0];
    assert.equal(st.status, "pending");
    assert.equal(st.attempts, 1);
    assert.equal(st.future_retry, true);

    // Force immediate retry & simulate Timeout (AbortError) containing token in message
    await pool.query(`UPDATE public.notification_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id5xx]);
    const mockTimeout: TelegramFetchFn = async () => {
      const err = new Error(`AbortError at https://api.telegram.org/bot${fakeBotToken}/sendMessage`);
      err.name = "AbortError";
      throw err;
    };
    const r2 = await processOutboxBatch({ pool, fetchFn: mockTimeout, configOverride: mockConfig, logger: mockLogger });
    assert.equal(r2.retried, 1);

    // 3rd attempt (500) -> dead_letter
    await pool.query(`UPDATE public.notification_outbox SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [id5xx]);
    const r3 = await processOutboxBatch({ pool, fetchFn: mock503, configOverride: mockConfig, logger: mockLogger });
    assert.equal(r3.deadLettered, 1);
    st = (await pool.query(`SELECT status, attempts, last_error FROM public.notification_outbox WHERE id = $1`, [id5xx])).rows[0];
    assert.equal(st.status, "dead_letter");
    assert.equal(st.attempts, 3);
    assert.doesNotMatch(String(st.last_error), new RegExp(fakeBotToken));

    // 2. HTTP 401 -> non-retryable immediate dead_letter
    const id4xx = (
      await pool.query(
        `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
         VALUES ($1, 'telegram_admin', '{"orderCode":"SF-4XX","amountUsd":3}'::jsonb) RETURNING id`,
        [`tg_4xx_${runTag}`]
      )
    ).rows[0].id as string;
    const mock401: TelegramFetchFn = async () => ({ ok: false, status: 401, json: async () => ({}) });
    const r4 = await processOutboxBatch({ pool, fetchFn: mock401, configOverride: mockConfig, logger: mockLogger });
    assert.equal(r4.deadLettered, 1);
    const st4 = (await pool.query(`SELECT status, attempts FROM public.notification_outbox WHERE id = $1`, [id4xx])).rows[0];
    assert.equal(st4.status, "dead_letter");
    assert.equal(st4.attempts, 1);

    // Ensure bot token NEVER appeared in any log line
    for (const line of loggedLines) {
      assert.doesNotMatch(line, new RegExp(fakeBotToken));
    }
  });

  it("Telegram: Parallel workers use SKIP LOCKED without overlap, recover stale lease, enforce dedup_key, and respect disabled flag", async () => {
    const ins = await pool.query(
      `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
       VALUES ($1, 'telegram_admin', '{"orderCode":"SF-PAR-1","amountUsd":4}'::jsonb),
              ($2, 'telegram_admin', '{"orderCode":"SF-PAR-2","amountUsd":5}'::jsonb)
       RETURNING id`,
      [`tg_par1_${runTag}`, `tg_par2_${runTag}`]
    );
    const id1 = ins.rows[0].id as string;

    // Duplicate dedup_key is ignored/blocked cleanly
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.notification_outbox (dedup_key, channel, payload) VALUES ($1, 'telegram_admin', '{}'::jsonb)`,
          [`tg_par1_${runTag}`]
        ),
      (err: unknown) => (err as { code?: string }).code === "23505"
    );

    const [c1, c2, c3] = await Promise.all([
      claimNextOutboxRow(pool, 60),
      claimNextOutboxRow(pool, 60),
      claimNextOutboxRow(pool, 60),
    ]);
    const claimed = [c1?.id, c2?.id, c3?.id].filter(Boolean);
    assert.equal(claimed.length, 2);
    assert.equal(new Set(claimed).size, 2);

    // Expire lease on id1 -> recover via claimNextOutboxRow
    await pool.query(`UPDATE public.notification_outbox SET locked_until = NOW() - INTERVAL '5 seconds' WHERE id = $1`, [id1]);
    const reclaimed = await claimNextOutboxRow(pool, 60);
    assert.equal(reclaimed?.id, id1);

    // Disabled flag prevents worker start & processing (0 HTTP calls)
    let called = 0;
    const disabledCfg = { ...mockConfig, enabled: false, isConfigured: false };
    const worker = new TelegramOutboxWorker({
      pool,
      configOverride: disabledCfg,
      fetchFn: async () => {
        called += 1;
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
    });
    assert.equal(worker.start(), false);
    const noopRes = await processOutboxBatch({ pool, configOverride: disabledCfg });
    assert.equal(noopRes.claimed, 0);
    assert.equal(called, 0);
    await worker.stop();
  });

  it("Telegram: Worker HTTP failure never affects POST /api/orders creation", async () => {
    const ordRes = await reqJson(baseUrl, "/api/orders", {
      method: "POST",
      token: "tok-t207-s",
      body: {
        batchId,
        quantity: 1,
        paymentMethod: "card_p2p",
        paymentRef: `OUTBOX-FAIL-${runTag}`,
        idempotencyKey: `idem-outbox-fail-${runTag}`,
      },
    });
    assert.equal(ordRes.status, 201);
    assert.equal(ordRes.json.status, "pending_payment");

    // Simulate worker failing with network error -> order still intact in DB
    const failingFetch: TelegramFetchFn = async () => {
      throw new Error("ECONNREFUSED telegram mock");
    };
    await processOutboxBatch({
      pool,
      fetchFn: failingFetch,
      configOverride: mockConfig,
      logger: { warn: () => {}, error: () => {} },
    });
    const ordCheck = await pool.query(`SELECT status FROM public.orders WHERE id = $1`, [ordRes.json.id]);
    assert.equal(ordCheck.rows[0].status, "pending_payment");
  });

  // --------------------------------------------------------------------------
  // TASK 209: STALE WORKER FENCING, INITIAL TICK & IDEMPOTENT SHUTDOWN
  // --------------------------------------------------------------------------
  it("TASK 209 (P2-1): Stale Worker A cannot overwrite Worker B's active claim or final sent status", async () => {
    await pool.query(`DELETE FROM public.notification_outbox WHERE status IN ('pending','processing')`);
    const ins = await pool.query(
      `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
       VALUES ($1, 'telegram_admin', '{"orderCode":"SF-FENCE-1","amountUsd":5}'::jsonb)
       RETURNING id`,
      [`tg_fence_${runTag}`]
    );
    const id = ins.rows[0].id as string;

    // 1. Worker A claims the row
    const claimA = await claimNextOutboxRow(pool, 60);
    assert.ok(claimA && claimA.id === id);

    // 2. Worker A stalls past lease expiry; Worker B reclaims the row
    await pool.query(
      `UPDATE public.notification_outbox SET locked_until = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
      [id]
    );
    const claimB = await claimNextOutboxRow(pool, 60);
    assert.ok(claimB && claimB.id === id);
    assert.notEqual(
      claimA.locked_until?.toISOString(),
      claimB.locked_until?.toISOString(),
      "Reclaimed row must receive a strictly newer fenced locked_until"
    );

    // 3. Stale Worker A tries to fail/retry WHILE Worker B is still processing -> MUST be ignored (0 rows)
    const staleWhileActive = await completeOutboxRow(
      pool,
      claimA,
      { ok: false, retryable: true, error: "Stale timeout from A" },
      { maxAttempts: 3, botToken: fakeBotToken, logger: { warn: () => {}, error: () => {} } }
    );
    assert.equal(staleWhileActive.outcome, "stale_ignored");
    const midRow = (await pool.query(`SELECT status, attempts FROM public.notification_outbox WHERE id = $1`, [id])).rows[0];
    assert.equal(midRow.status, "processing", "Worker B active claim must remain intact");
    assert.equal(midRow.attempts, 0);

    // 4. Worker B succeeds and marks row sent
    const resB = await completeOutboxRow(
      pool,
      claimB,
      { ok: true, retryable: false, statusCode: 200 },
      { maxAttempts: 3, botToken: fakeBotToken, logger: { warn: () => {}, error: () => {} } }
    );
    assert.equal(resB.outcome, "sent");

    // 5. Stale Worker A returns late with non-retryable 401 -> MUST NOT overwrite sent -> dead_letter
    const staleAfterSent = await completeOutboxRow(
      pool,
      claimA,
      { ok: false, retryable: false, statusCode: 401, error: "Stale 401 from A" },
      { maxAttempts: 3, botToken: fakeBotToken, logger: { warn: () => {}, error: () => {} } }
    );
    assert.equal(staleAfterSent.outcome, "stale_ignored");

    const finalRow = (await pool.query(`SELECT status, sent_at, attempts FROM public.notification_outbox WHERE id = $1`, [id])).rows[0];
    assert.equal(finalRow.status, "sent", "Final status MUST stay sent");
    assert.ok(finalRow.sent_at);
    assert.equal(finalRow.attempts, 0);
  });

  it("TASK 209 (P2-2): Worker start() fires one non-blocking initial tick, prevents overlapping ticks, and survives tick error", async () => {
    await pool.query(`DELETE FROM public.notification_outbox WHERE status IN ('pending','processing')`);
    await pool.query(
      `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
       VALUES ($1, 'telegram_admin', '{"orderCode":"SF-INIT-1","amountUsd":3}'::jsonb)`,
      [`tg_init_${runTag}`]
    );

    let httpCalls = 0;
    let inFlightConcurrent = 0;
    let maxConcurrent = 0;
    const mockFetch: TelegramFetchFn = async () => {
      httpCalls += 1;
      inFlightConcurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlightConcurrent);
      await new Promise((r) => setTimeout(r, 40));
      inFlightConcurrent -= 1;
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    };

    const worker = new TelegramOutboxWorker({
      pool,
      fetchFn: mockFetch,
      configOverride: { ...mockConfig, pollIntervalMs: 60_000 },
      logger: { warn: () => {}, error: () => {} },
    });

    assert.equal(worker.start(), true);
    // Fire overlapping triggerTick calls immediately -> only 1 batch may run
    await Promise.all([
      new Promise((r) => setTimeout(r, 80)),
      worker.triggerTick(),
      worker.triggerTick(),
    ]);
    await worker.stop();

    assert.equal(httpCalls, 1, "Initial tick should deliver the row exactly once");
    assert.equal(maxConcurrent, 1, "Ticks must never overlap");
  });

  it("TASK 209 (P2-2): SIGTERM + SIGINT back-to-back executes graceful shutdown strictly once in worker->server->db order", async () => {
    const order: string[] = [];
    let exitCodes: number[] = [];
    const shutdown = createGracefulShutdown({
      stopWorker: async () => {
        await new Promise((r) => setTimeout(r, 25));
        order.push("worker_stopped");
      },
      closeServer: async () => {
        order.push("server_closed");
      },
      closeDb: async () => {
        order.push("db_closed");
      },
      exitFn: (code) => {
        exitCodes.push(code);
      },
      logger: { log: () => {}, error: () => {} },
    });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);
    assert.deepEqual(order, ["worker_stopped", "server_closed", "db_closed"]);
    assert.deepEqual(exitCodes, [0]);
  });
});
