import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const readMig = (name: string) =>
  fs.readFileSync(path.join(repoRoot, "supabase/migrations", name), "utf8");

const MIG_009 = readMig("009_manual_card_verification_and_outbox.sql");
const MIG_009_RB = readMig("009_manual_card_verification_and_outbox_rollback.sql");

const BOOTSTRAP_SQL = `
CREATE EXTENSION IF NOT EXISTS pgcrypto;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    CREATE PUBLICATION supabase_realtime;
  END IF;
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

describe("Migration 009: Manual Card Verification & Durable Outbox (PG 17)", { skip: !DB_URL }, () => {
  let pool: Pool;
  const runTag = crypto.randomUUID().slice(0, 8);
  const createdOrderIds: string[] = [];
  const createdBatchIds: string[] = [];
  const createdRestaurantIds: string[] = [];
  const createdUserIds: string[] = [];
  const createdOutboxIds: string[] = [];

  before(async () => {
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
      ]) {
        await runInTx(pool, readMig(mig));
      }
    }
    await runInTx(pool, MIG_009);
  });

  after(async () => {
    if (!pool) return;
    try {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        if (createdOutboxIds.length > 0) {
          await c.query(`DELETE FROM public.notification_outbox WHERE id = ANY($1::uuid[])`, [createdOutboxIds]);
        }
        if (createdOrderIds.length > 0) {
          await c.query(`DELETE FROM public.payments WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
          await c.query(`DELETE FROM public.order_items WHERE order_id = ANY($1::uuid[])`, [createdOrderIds]);
          await c.query(`DELETE FROM public.orders WHERE id = ANY($1::uuid[])`, [createdOrderIds]);
        }
        if (createdBatchIds.length > 0) {
          await c.query(`DELETE FROM public.food_batches WHERE id = ANY($1::uuid[])`, [createdBatchIds]);
        }
        if (createdRestaurantIds.length > 0) {
          await c.query(`DELETE FROM public.restaurants WHERE id = ANY($1::uuid[])`, [createdRestaurantIds]);
        }
        if (createdUserIds.length > 0) {
          await c.query(`DELETE FROM public.students WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
          await c.query(`DELETE FROM public.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
        }
        await c.query("COMMIT");
      } catch {
        await c.query("ROLLBACK").catch(() => {});
      } finally {
        c.release();
      }
    } finally {
      await pool.end();
    }
  });

  it("fails closed if Migration 008 couriers.date_of_birth ACL precondition is violated", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`GRANT SELECT (date_of_birth) ON public.couriers TO authenticated`);
      await assert.rejects(
        () => c.query(MIG_009),
        /Migration 008 prerequisite missing: authenticated still has SELECT on public\.couriers\.date_of_birth/i
      );
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("enforces RLS, zero PUBLIC/anon/authenticated CRUD on notification_outbox, and hidden delivery_pin", async () => {
    const res = await pool.query(`
      SELECT
        (SELECT rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename = 'notification_outbox') AS rls_on,
        has_table_privilege('public', 'public.notification_outbox', 'SELECT') AS pub_sel,
        has_table_privilege('public', 'public.notification_outbox', 'INSERT') AS pub_ins,
        has_table_privilege('public', 'public.notification_outbox', 'UPDATE') AS pub_upd,
        has_table_privilege('public', 'public.notification_outbox', 'DELETE') AS pub_del,
        has_table_privilege('anon', 'public.notification_outbox', 'SELECT') AS anon_sel,
        has_table_privilege('anon', 'public.notification_outbox', 'INSERT') AS anon_ins,
        has_table_privilege('anon', 'public.notification_outbox', 'UPDATE') AS anon_upd,
        has_table_privilege('anon', 'public.notification_outbox', 'DELETE') AS anon_del,
        has_table_privilege('authenticated', 'public.notification_outbox', 'SELECT') AS auth_sel,
        has_table_privilege('authenticated', 'public.notification_outbox', 'INSERT') AS auth_ins,
        has_table_privilege('authenticated', 'public.notification_outbox', 'UPDATE') AS auth_upd,
        has_table_privilege('authenticated', 'public.notification_outbox', 'DELETE') AS auth_del,
        has_table_privilege('service_role', 'public.notification_outbox', 'SELECT') AS srv_sel,
        has_table_privilege('service_role', 'public.notification_outbox', 'INSERT') AS srv_ins,
        has_table_privilege('service_role', 'public.notification_outbox', 'UPDATE') AS srv_upd,
        has_column_privilege('authenticated', 'public.orders', 'delivery_pin', 'SELECT') AS auth_pin_sel,
        has_column_privilege('authenticated', 'public.couriers', 'date_of_birth', 'SELECT') AS auth_dob_sel,
        to_regclass('public.idx_notification_outbox_stale_lease') IS NOT NULL AS has_stale_idx
    `);
    const row = res.rows[0];
    assert.equal(row.rls_on, true);
    for (const key of [
      "pub_sel", "pub_ins", "pub_upd", "pub_del",
      "anon_sel", "anon_ins", "anon_upd", "anon_del",
      "auth_sel", "auth_ins", "auth_upd", "auth_del",
    ]) {
      assert.equal(row[key], false, `Expected ${key} to be false`);
    }
    assert.equal(row.srv_sel, true);
    assert.equal(row.srv_ins, true);
    assert.equal(row.srv_upd, true);
    assert.equal(row.auth_pin_sel, false);
    assert.equal(row.auth_dob_sel, false);
    assert.equal(row.has_stale_idx, true);
  });

  it("blocks duplicate normalized card_p2p payment_ref on active orders and supports verified_by_admin NULL & UUID", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const uRes = await c.query(
        `INSERT INTO public.users (email, full_name, role) VALUES ($1, 'M009 Student', 'student') RETURNING id`,
        [`m009_u_${runTag}@test.local`]
      );
      const sRes = await c.query(
        `INSERT INTO public.students (user_id, university_name, student_id_code) VALUES ($1, 'TUIT', $2) RETURNING id`,
        [uRes.rows[0].id, `M009-${runTag}`]
      );
      const adminAuthUid = crypto.randomUUID();
      await c.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [
        adminAuthUid,
        `m009_adm_${runTag}@test.local`,
      ]);
      const adminRes = await c.query(
        `INSERT INTO public.users (auth_user_id, email, full_name, role) VALUES ($1, $2, 'M009 Admin', 'admin') RETURNING id`,
        [adminAuthUid, `m009_adm_${runTag}@test.local`]
      );
      const rOwner = await c.query(
        `INSERT INTO public.users (email, full_name, role) VALUES ($1, 'M009 Rest', 'restaurant') RETURNING id`,
        [`m009_r_${runTag}@test.local`]
      );
      const rRes = await c.query(
        `INSERT INTO public.restaurants (owner_user_id, name, category, address, campus_zone, phone)
         VALUES ($1, 'M009 Kitchen', 'Uzbek', '123 Campus St', 'Zone A', '+998900000001') RETURNING id`,
        [rOwner.rows[0].id]
      );

      const o1 = await c.query(
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, payment_method, payment_ref, payment_deadline_at)
         VALUES ($1, $2, $3, 5.00, 5.00, $4, '1234', 'pending_payment', 'card_p2p', $5, NOW() + INTERVAL '15 minutes')
         RETURNING id`,
        [`SHAVQ-009-A-${runTag}`, sRes.rows[0].id, rRes.rows[0].id, `QR-A-${runTag}`, `  REF-${runTag}  `]
      );

      // Duplicate normalized ref must raise 23505
      await c.query("SAVEPOINT sp_dup");
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, payment_method, payment_ref)
             VALUES ($1, $2, $3, 5.00, 5.00, $4, '5678', 'pending_payment', 'card_p2p', $5)`,
            [`SHAVQ-009-B-${runTag}`, sRes.rows[0].id, rRes.rows[0].id, `QR-B-${runTag}`, `ref-${runTag}`]
          ),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, "23505");
          return true;
        }
      );
      await c.query("ROLLBACK TO SAVEPOINT sp_dup");

      // verified_by_admin = NULL (api_key mode)
      const pNull = await c.query(
        `INSERT INTO public.payments (order_id, provider, amount_usd, status, verified_by_admin, verified_at)
         VALUES ($1, 'card_p2p', 5.00, 'succeeded', NULL, NOW()) RETURNING verified_by_admin`,
        [o1.rows[0].id]
      );
      assert.equal(pNull.rows[0].verified_by_admin, null);

      // Reuse ref after cancel, then test verified_by_admin = admin UUID (JWT mode) + rejection_reason on o3
      await c.query(`UPDATE public.orders SET status = 'cancelled', inventory_restored_at = NOW() WHERE id = $1`, [
        o1.rows[0].id,
      ]);
      const o3 = await c.query(
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, payment_method, payment_ref)
         VALUES ($1, $2, $3, 5.00, 5.00, $4, '9012', 'pending_payment', 'card_p2p', $5) RETURNING id`,
        [`SHAVQ-009-C-${runTag}`, sRes.rows[0].id, rRes.rows[0].id, `QR-C-${runTag}`, `ref-${runTag}`]
      );
      assert.ok(o3.rows[0].id);

      const pUuid = await c.query(
        `INSERT INTO public.payments (order_id, provider, amount_usd, status, verified_by_admin, verified_at, rejection_reason)
         VALUES ($1, 'card_p2p', 5.00, 'rejected', $2, NOW(), 'Amount mismatch') RETURNING verified_by_admin, rejection_reason`,
        [o3.rows[0].id, adminRes.rows[0].id]
      );
      assert.equal(pUuid.rows[0].verified_by_admin, adminRes.rows[0].id);
      assert.equal(pUuid.rows[0].rejection_reason, "Amount mismatch");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("restores multi-batch inventory in ID ASC FOR UPDATE order without deadlock or over-cap under parallel race", async () => {
    const setup = await pool.connect();
    let orderId = "";
    let batch1Id = "";
    let batch2Id = "";
    try {
      await setup.query("BEGIN");
      const u1 = await setup.query(
        `INSERT INTO public.users (email, full_name, role) VALUES ($1, 'Race Student', 'student') RETURNING id`,
        [`m009_race_s_${runTag}@test.local`]
      );
      createdUserIds.push(u1.rows[0].id);
      const s1 = await setup.query(
        `INSERT INTO public.students (user_id, university_name, student_id_code) VALUES ($1, 'TUIT', $2) RETURNING id`,
        [u1.rows[0].id, `RACE-${runTag}`]
      );
      const u2 = await setup.query(
        `INSERT INTO public.users (email, full_name, role) VALUES ($1, 'Race Rest', 'restaurant') RETURNING id`,
        [`m009_race_r_${runTag}@test.local`]
      );
      createdUserIds.push(u2.rows[0].id);
      const r1 = await setup.query(
        `INSERT INTO public.restaurants (owner_user_id, name, category, address, campus_zone, phone)
         VALUES ($1, 'Race Kitchen', 'Uzbek', '124 Campus St', 'Zone B', '+998900000002') RETURNING id`,
        [u2.rows[0].id]
      );
      createdRestaurantIds.push(r1.rows[0].id);

      const b1 = await setup.query(
        `INSERT INTO public.food_batches (restaurant_id, title, storage_type, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, status)
         VALUES ($1, 'Race Plov', 'hot', NOW(), NOW() + INTERVAL '2 hours', NOW() + INTERVAL '2 hours', 6.00, 3.00, 5, 3, 'active') RETURNING id`,
        [r1.rows[0].id]
      );
      const b2 = await setup.query(
        `INSERT INTO public.food_batches (restaurant_id, title, storage_type, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, status)
         VALUES ($1, 'Race Samsa', 'hot', NOW(), NOW() + INTERVAL '2 hours', NOW() + INTERVAL '2 hours', 4.00, 2.00, 4, 0, 'sold_out') RETURNING id`,
        [r1.rows[0].id]
      );
      batch1Id = b1.rows[0].id;
      batch2Id = b2.rows[0].id;
      createdBatchIds.push(batch1Id, batch2Id);

      const o1 = await setup.query(
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, payment_method, payment_ref)
         VALUES ($1, $2, $3, 16.00, 16.00, $4, '4321', 'pending_payment', 'card_p2p', $5) RETURNING id`,
        [`SHAVQ-RACE-${runTag}`, s1.rows[0].id, r1.rows[0].id, `QR-RACE-${runTag}`, `RACE-REF-${runTag}`]
      );
      orderId = o1.rows[0].id;
      createdOrderIds.push(orderId);

      // Deliberately add qty=5 (> initial_qty=4) on batch2 to verify LEAST(initial_qty, ...) over-cap protection
      await setup.query(
        `INSERT INTO public.order_items (order_id, food_batch_id, quantity, unit_price_usd, line_total_usd)
         VALUES ($1, $2, 2, 3.00, 6.00), ($1, $3, 5, 2.00, 10.00)`,
        [orderId, batch1Id, batch2Id]
      );
      await setup.query("COMMIT");
    } catch (err) {
      await setup.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      setup.release();
    }

    const attemptRestore = async (targetStatus: "cancelled" | "expired") => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const upd = await client.query(
          `UPDATE public.orders
           SET status = $2::public.order_status, inventory_restored_at = NOW()
           WHERE id = $1 AND status = 'pending_payment' AND inventory_restored_at IS NULL
           RETURNING id`,
          [orderId, targetStatus]
        );
        if (upd.rowCount === 1) {
          // Deterministic ID ASC row-lock prevents deadlocks across multi-batch orders
          await client.query(
            `SELECT id FROM public.food_batches
             WHERE id IN (SELECT food_batch_id FROM public.order_items WHERE order_id = $1)
             ORDER BY id ASC
             FOR UPDATE`,
            [orderId]
          );
          await client.query(
            `UPDATE public.food_batches b
             SET remaining_qty = LEAST(b.initial_qty, b.remaining_qty + oi.quantity),
                 status = CASE WHEN b.status = 'sold_out' AND b.expires_at > NOW() THEN 'active' ELSE b.status END
             FROM public.order_items oi
             WHERE oi.order_id = $1 AND oi.food_batch_id = b.id`,
            [orderId]
          );
        }
        await client.query("COMMIT");
        return upd.rowCount ?? 0;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    };

    const results = await Promise.all([
      attemptRestore("cancelled"),
      attemptRestore("cancelled"),
      attemptRestore("expired"),
    ]);
    assert.equal(
      results.reduce((a, b) => a + b, 0),
      1,
      "Exactly one concurrent cancel/reject/expire worker may restore inventory"
    );

    const bCheck = await pool.query(
      `SELECT id, remaining_qty, initial_qty, status FROM public.food_batches WHERE id = ANY($1::uuid[])`,
      [[batch1Id, batch2Id]]
    );
    const byId = new Map(bCheck.rows.map((r) => [r.id as string, r]));
    assert.equal(byId.get(batch1Id)?.remaining_qty, 5);
    assert.equal(byId.get(batch2Id)?.remaining_qty, 4, "Over-cap must be clamped to initial_qty=4");
    assert.equal(byId.get(batch2Id)?.status, "active", "sold_out batch with future expires_at must reactivate");
  });

  it("supports SKIP LOCKED parallel outbox claim, stale lease recovery, retries, dead_letter, and mocked Telegram HTTP", async () => {
    const ins = await pool.query(
      `INSERT INTO public.notification_outbox (dedup_key, channel, payload)
       VALUES
         ($1, 'telegram_admin', '{"order_code":"SHAVQ-T1","amount_usd":5}'::jsonb),
         ($2, 'telegram_admin', '{"order_code":"SHAVQ-T2","amount_usd":7}'::jsonb)
       RETURNING id`,
      [`tg_claim_1_${runTag}`, `tg_claim_2_${runTag}`]
    );
    const id1 = ins.rows[0].id as string;
    const id2 = ins.rows[1].id as string;
    createdOutboxIds.push(id1, id2);

    const claimOne = async () => {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        const claimed = await c.query(
          `WITH next_row AS (
             SELECT id FROM public.notification_outbox
             WHERE id = ANY($1::uuid[])
               AND (
                 (status = 'pending' AND next_attempt_at <= NOW())
                 OR (status = 'processing' AND locked_until < NOW())
               )
             ORDER BY next_attempt_at ASC, id ASC
             LIMIT 1
             FOR UPDATE SKIP LOCKED
           )
           UPDATE public.notification_outbox o
           SET status = 'processing', locked_until = NOW() + INTERVAL '60 seconds'
           FROM next_row
           WHERE o.id = next_row.id
           RETURNING o.id, o.payload, o.attempts`,
          [[id1, id2]]
        );
        await c.query("COMMIT");
        return claimed.rows[0] ?? null;
      } catch (err) {
        await c.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    };

    const [w1, w2, w3] = await Promise.all([claimOne(), claimOne(), claimOne()]);
    const claimedIds = [w1?.id, w2?.id, w3?.id].filter(Boolean);
    assert.equal(claimedIds.length, 2, "Exactly 2 rows should be claimed across 3 parallel workers");
    assert.equal(new Set(claimedIds).size, 2, "SKIP LOCKED must assign distinct rows to parallel workers");

    // Expire lease on id1 to simulate worker crash, then reclaim
    await pool.query(
      `UPDATE public.notification_outbox SET locked_until = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
      [id1]
    );
    const reclaimed = await claimOne();
    assert.equal(reclaimed?.id, id1, "Stale processing lease must be reclaimable");

    // Mocked Telegram HTTP transport (zero live network calls)
    const mockTelegramHttp = async (payload: { order_code: string }): Promise<{ ok: boolean; error?: string }> => {
      if (payload.order_code === "SHAVQ-T1") {
        return { ok: false, error: "503 Telegram API unavailable (mock)" };
      }
      return { ok: true };
    };

    // Drive id1 through max retries (5) -> dead_letter
    for (let i = 1; i <= 5; i++) {
      const resp = await mockTelegramHttp({ order_code: "SHAVQ-T1" });
      assert.equal(resp.ok, false);
      const nextStatus = i >= 5 ? "dead_letter" : "pending";
      await pool.query(
        `UPDATE public.notification_outbox
         SET attempts = attempts + 1, status = $2, last_error = $3, locked_until = NULL,
             next_attempt_at = NOW() + INTERVAL '1 second'
         WHERE id = $1`,
        [id1, nextStatus, resp.error]
      );
    }

    // Drive id2 -> sent via mock 200 OK
    const okResp = await mockTelegramHttp({ order_code: "SHAVQ-T2" });
    assert.equal(okResp.ok, true);
    await pool.query(
      `UPDATE public.notification_outbox
       SET status = 'sent', sent_at = NOW(), locked_until = NULL, last_error = NULL
       WHERE id = $1`,
      [id2]
    );

    const finalRows = await pool.query(
      `SELECT id, status, attempts, last_error, sent_at FROM public.notification_outbox WHERE id = ANY($1::uuid[])`,
      [[id1, id2]]
    );
    const byId = new Map(finalRows.rows.map((r) => [r.id as string, r]));
    assert.equal(byId.get(id1)?.status, "dead_letter");
    assert.equal(byId.get(id1)?.attempts, 5);
    assert.match(String(byId.get(id1)?.last_error), /503 Telegram/);
    assert.equal(byId.get(id2)?.status, "sent");
    assert.ok(byId.get(id2)?.sent_at);
  });

  it("supports idempotent re-apply and clean manual rollback/re-apply cycle", async () => {
    await runInTx(pool, MIG_009);
    await runInTx(pool, MIG_009_RB);
    const afterRb = await pool.query(`
      SELECT
        to_regclass('public.notification_outbox') AS tbl,
        to_regclass('public.idx_notification_outbox_stale_lease') AS stale_idx
    `);
    assert.equal(afterRb.rows[0].tbl, null);
    assert.equal(afterRb.rows[0].stale_idx, null);
    await runInTx(pool, MIG_009);
    const afterReapply = await pool.query(`
      SELECT
        to_regclass('public.notification_outbox') AS tbl,
        to_regclass('public.idx_notification_outbox_stale_lease') AS stale_idx
    `);
    assert.notEqual(afterReapply.rows[0].tbl, null);
    assert.notEqual(afterReapply.rows[0].stale_idx, null);
  });
});
