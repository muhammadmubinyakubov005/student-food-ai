import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool, PoolClient } from "pg";
import { createApp } from "../src/app.js";
import { closeDbPool, setDbPoolForTest } from "../src/db/pool.js";
import { AuthActor } from "../src/middleware/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const readMig = (name: string) =>
  fs.readFileSync(path.join(repoRoot, "supabase/migrations", name), "utf8");

const MIG_008 = readMig("008_courier_defense_and_privacy.sql");
const MIG_008_RB = readMig("008_courier_defense_and_privacy_rollback.sql");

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

async function assertRejected(
  c: PoolClient,
  sp: string,
  sql: string,
  params: unknown[],
  codePat: RegExp | null,
  msgPat: RegExp
): Promise<void> {
  await c.query(`SAVEPOINT ${sp}`);
  await assert.rejects(
    () => c.query(sql, params),
    (err: unknown) => {
      const e = err as { code?: string; message?: string };
      if (codePat) assert.match(e.code ?? "", codePat, `Got ${e.code}: ${e.message}`);
      assert.match(e.message ?? "", msgPat);
      return true;
    }
  );
  await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
}

async function req(baseUrl: string, pathname: string, opts?: RequestInit & { token?: string }) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(opts?.headers as Record<string, string> | undefined),
  };
  if (opts?.token) headers.Authorization = `Bearer ${opts.token}`;
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method: opts?.method ?? "GET",
    headers,
    body: opts?.body,
  });
  const text = await resp.text();
  return { status: resp.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

describe("008_courier_defense_and_privacy.sql — PostgreSQL 17.12 Security Suite", { skip: !DB_URL }, () => {
  let pool: Pool;
  let srv: { url: string; close: () => Promise<void> };

  const IDS = {
    authAdmin: "a9000000-0000-4000-8000-000000000000",
    authStudA: "a9000000-0000-4000-8000-000000000001",
    authStudB: "a9000000-0000-4000-8000-000000000002",
    authRestA: "a9000000-0000-4000-8000-000000000003",
    userAdmin: "b9000000-0000-4000-8000-000000000000",
    userStudA: "b9000000-0000-4000-8000-000000000001",
    userStudB: "b9000000-0000-4000-8000-000000000002",
    userRestA: "b9000000-0000-4000-8000-000000000003",
    studA:     "c9000000-0000-4000-8000-000000000001",
    studB:     "c9000000-0000-4000-8000-000000000002",
    courA:     "d9000000-0000-4000-8000-000000000001",
    courB:     "d9000000-0000-4000-8000-000000000002",
    restA:     "e9000000-0000-4000-8000-000000000003",
    ordA:      "f9000000-0000-4000-8000-000000000001",
    ordB1:     "f9000000-0000-4000-8000-000000000002",
    ordB2:     "f9000000-0000-4000-8000-000000000003",
  };

  const ACTORS: Record<string, AuthActor> = {
    "tok-admin": { authenticated: true, authUserId: IDS.authAdmin, userId: IDS.userAdmin, email: "adm@t008.invalid", fullName: "Admin 008", role: "admin", isActive: true, authMode: "supabase_jwt" },
    "tok-sa":    { authenticated: true, authUserId: IDS.authStudA, userId: IDS.userStudA, email: "sa@t008.invalid",  fullName: "Stud A",    role: "student", isActive: true, authMode: "supabase_jwt" },
    "tok-sb":    { authenticated: true, authUserId: IDS.authStudB, userId: IDS.userStudB, email: "sb@t008.invalid",  fullName: "Stud B",    role: "student", isActive: true, authMode: "supabase_jwt" },
  };

  before(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const ver = await pool.query<{ version: string }>(`SELECT version()`);
    console.log("PG ENGINE:", ver.rows[0].version);
    assert.match(ver.rows[0].version, /PostgreSQL 17\b/i);
    setDbPoolForTest(pool);

    await pool.query(`
      DROP SCHEMA IF EXISTS public CASCADE;
      CREATE SCHEMA public;
      DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role NOLOGIN BYPASSRLS; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY, email TEXT UNIQUE NOT NULL);
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      DO $$ BEGIN DROP PUBLICATION IF EXISTS supabase_realtime; CREATE PUBLICATION supabase_realtime; END $$;
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    `);

    for (const f of [
      "001_core_schema.sql",
      "002_rls_security.sql",
      "003_seed_pilot.sql",
      "004_realtime_and_auth.sql",
      "005_p0_security_hardening.sql",
      "006_p1_production_architecture.sql",
      "007_student_courier_ecosystem.sql",
      "008_courier_defense_and_privacy.sql",
    ]) {
      await runInTx(pool, readMig(f));
    }

    await pool.query(
      `INSERT INTO auth.users (id, email) VALUES
         ($1, 'adm@t008.invalid'), ($2, 'sa@t008.invalid'), ($3, 'sb@t008.invalid'), ($4, 'ra@t008.invalid')`,
      [IDS.authAdmin, IDS.authStudA, IDS.authStudB, IDS.authRestA]
    );
    await pool.query(
      `INSERT INTO public.users (id, auth_user_id, email, full_name, role) VALUES
         ($1, $5, 'adm@t008.invalid', 'Admin 008', 'admin'),
         ($2, $6, 'sa@t008.invalid',  'Stud A',    'student'),
         ($3, $7, 'sb@t008.invalid',  'Stud B',    'student'),
         ($4, $8, 'ra@t008.invalid',  'Rest A',    'restaurant')`,
      [IDS.userAdmin, IDS.userStudA, IDS.userStudB, IDS.userRestA, IDS.authAdmin, IDS.authStudA, IDS.authStudB, IDS.authRestA]
    );
    await pool.query(
      `INSERT INTO public.students (id, user_id, university_name, student_id_code, verification_state) VALUES
         ($1, $3, 'TSUE', 'T008-SA', 'verified'),
         ($2, $4, 'TSUE', 'T008-SB', 'verified')`,
      [IDS.studA, IDS.studB, IDS.userStudA, IDS.userStudB]
    );
    await pool.query(
      `INSERT INTO public.couriers (
         id, user_id, student_id, courier_status, date_of_birth,
         legal_eligibility_declared, terms_version, age_verified_at,
         reviewed_by_admin, reviewed_at, review_note, courier_agreement_accepted_at, is_online
       ) VALUES
         ($1, $3, $5, 'approved', (CURRENT_DATE - INTERVAL '21 years')::date, TRUE, 'v1', NOW(), $7, NOW(), 'INTERNAL-ADMIN-NOTE-SECRET', NOW(), FALSE),
         ($2, $4, $6, 'approved', (CURRENT_DATE - INTERVAL '22 years')::date, TRUE, 'v1', NOW(), $7, NOW(), 'INTERNAL-NOTE-B', NOW(), FALSE)`,
      [IDS.courA, IDS.courB, IDS.userStudA, IDS.userStudB, IDS.studA, IDS.studB, IDS.userAdmin]
    );
    await pool.query(
      `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state)
       VALUES ($1, $2, 'Rest 008', 'Campus 1', 'Zone A', '+998000008801', 'verified')`,
      [IDS.restA, IDS.userRestA]
    );
    await pool.query(
      `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, fulfillment_mode)
       VALUES
         ($1, 'T008-ORD-A',  $4, $6, 2.00, 2.45, 'QR-T008-A',  '1111', 'confirmed'::public.order_status, 'student_delivery'),
         ($2, 'T008-ORD-B1', $5, $6, 2.00, 2.45, 'QR-T008-B1', '2222', 'confirmed'::public.order_status, 'student_delivery'),
         ($3, 'T008-ORD-B2', $5, $6, 2.00, 2.45, 'QR-T008-B2', '3333', 'confirmed'::public.order_status, 'student_delivery')`,
      [IDS.ordA, IDS.ordB1, IDS.ordB2, IDS.studA, IDS.studB, IDS.restA]
    );

    const { server } = createApp({
      disableRateLimit: true,
      tokenVerifier: async (t) => ACTORS[t] ?? null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    srv = {
      url: `http://127.0.0.1:${addr.port}`,
      close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    };
  });

  after(async () => {
    if (srv) await srv.close();
    await closeDbPool();
  });

  it("1. Static audit, 2x idempotency, and rollback/re-apply round-trip", async () => {
    const sqlNoComments = MIG_008.replace(/--.*$/gm, "");
    assert.doesNotMatch(sqlNoComments, /\bDROP\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.match(sqlNoComments, /IF\s+TG_OP\s*=\s*'INSERT'/i);
    assert.match(sqlNoComments, /ELSIF\s+TG_OP\s*=\s*'UPDATE'/i);
    assert.match(sqlNoComments, /\bFOR\s+SHARE\b/i);
    assert.match(MIG_008_RB, /RECOVERY ARTIFACT ONLY/i);
    assert.match(MIG_008_RB, /NEVER RUN AS A FORWARD MIGRATION/i);

    // 2x idempotency
    await runInTx(pool, MIG_008);
    await runInTx(pool, MIG_008);

    // Rollback -> verify restored 007 behavior (authenticated can SELECT date_of_birth), then re-apply 008
    await runInTx(pool, MIG_008_RB);
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      const dobAfterRb = await c.query(`SELECT date_of_birth FROM public.couriers WHERE id = $1`, [IDS.courA]);
      assert.equal(dobAfterRb.rows.length, 1);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
      await runInTx(pool, MIG_008);
    }
  });

  it("2. P2-1: Eligible assignment, expired suspension PASS; debt/suspension/agreement/age/self-delivery REJECTED", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");

      // Self-delivery rejected on INSERT and UPDATE
      await assertRejected(c, "sp_sd_upd", `UPDATE public.orders SET courier_id = $2 WHERE id = $1`, [IDS.ordA, IDS.courA], /^23514$/, /self-delivery/i);
      await assertRejected(
        c, "sp_sd_ins",
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, courier_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, fulfillment_mode)
         VALUES ('T008-SD-INS', $1, $2, $3, 1, 1.45, 'QR-T008-SD', '9999', 'courier_assigned', 'student_delivery')`,
        [IDS.studA, IDS.restA, IDS.courA], /^23514$/, /self-delivery/i
      );

      // Unpaid debt rejected
      await c.query(`SAVEPOINT sp_debt`);
      await c.query(`UPDATE public.couriers SET courier_unpaid_debt = 1.50 WHERE id = $1`, [IDS.courA]);
      await assertRejected(c, "sp_debt_upd", `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB1, IDS.courA], /^23514$/, /unpaid debt/i);
      await c.query(`ROLLBACK TO SAVEPOINT sp_debt`);

      // Active suspension rejected
      await c.query(`SAVEPOINT sp_susp`);
      await c.query(`UPDATE public.couriers SET courier_suspended_until = NOW() + INTERVAL '2 hours' WHERE id = $1`, [IDS.courA]);
      await assertRejected(c, "sp_susp_upd", `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB1, IDS.courA], /^23514$/, /suspended courier/i);
      await c.query(`ROLLBACK TO SAVEPOINT sp_susp`);

      // Missing agreement rejected
      await c.query(`SAVEPOINT sp_agr`);
      await c.query(`UPDATE public.couriers SET courier_agreement_accepted_at = NULL WHERE id = $1`, [IDS.courA]);
      await assertRejected(c, "sp_agr_upd", `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB1, IDS.courA], /^23514$/, /courier agreement/i);
      await c.query(`ROLLBACK TO SAVEPOINT sp_agr`);

      // Underage / NULL DOB / future DOB / missing age_verified_at rejected (bypassing couriers trigger in test tx to prove orders trigger independently blocks!)
      for (const [sp, colSql, errPat] of [
        ["sp_under",  `date_of_birth = (CURRENT_DATE - INTERVAL '17 years')::date`, /verified adult/i],
        ["sp_nulldb", `date_of_birth = NULL`, /verified adult/i],
        ["sp_futdb",  `date_of_birth = (CURRENT_DATE + INTERVAL '10 days')::date`, /verified adult/i],
        ["sp_noav",   `age_verified_at = NULL`, /age verification/i],
      ] as const) {
        await c.query(`SAVEPOINT ${sp}`);
        await c.query(`ALTER TABLE public.couriers DISABLE TRIGGER trg_couriers_enforce_eligibility`);
        await c.query(`UPDATE public.couriers SET ${colSql} WHERE id = $1`, [IDS.courA]);
        await c.query(`ALTER TABLE public.couriers ENABLE TRIGGER trg_couriers_enforce_eligibility`);
        await assertRejected(c, `${sp}_ord`, `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB1, IDS.courA], /^23514$/, errPat);
        await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
      }

      // Expired suspension PASSES
      await c.query(`SAVEPOINT sp_exp`);
      await c.query(`UPDATE public.couriers SET courier_suspended_until = NOW() - INTERVAL '1 minute' WHERE id = $1`, [IDS.courA]);
      const okExp = await c.query<{ courier_id: string }>(
        `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1 RETURNING courier_id`,
        [IDS.ordB1, IDS.courA]
      );
      assert.equal(okExp.rows[0].courier_id, IDS.courA);
      await c.query(`ROLLBACK TO SAVEPOINT sp_exp`);

      // Eligible courier assignment on INSERT (proving no unsafe OLD reference on INSERT)
      const okIns = await c.query<{ id: string }>(
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, courier_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, fulfillment_mode)
         VALUES ('T008-OK-INS', $1, $2, $3, 1.50, 1.95, 'QR-T008-OK', '4444', 'courier_assigned', 'student_delivery')
         RETURNING id`,
        [IDS.studB, IDS.restA, IDS.courA]
      );
      assert.ok(okIns.rows[0].id);

      // In-flight order transitions STILL SUCCEED after courier later gets debt & suspension
      await c.query(`UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB2, IDS.courA]);
      await c.query(`UPDATE public.couriers SET courier_status = 'suspended', courier_unpaid_debt = 9.00, courier_suspended_until = NOW() + INTERVAL '30 days' WHERE id = $1`, [IDS.courA]);
      assert.equal((await c.query(`UPDATE public.orders SET status = 'picked_up' WHERE id = $1`, [IDS.ordB2])).rowCount, 1);
      assert.equal((await c.query(`UPDATE public.orders SET status = 'delivered' WHERE id = $1`, [IDS.ordB2])).rowCount, 1);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("3. P3-3: Column-level SELECT privacy on public.couriers & review_note hidden from self API but kept for admin", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);

      // Sensitive columns and SELECT * rejected with 42501
      await assertRejected(c, "sp_dob",  `SELECT date_of_birth FROM public.couriers WHERE id = $1`, [IDS.courA], /^42501$/, /permission denied/i);
      await assertRejected(c, "sp_rn",   `SELECT review_note FROM public.couriers WHERE id = $1`, [IDS.courA], /^42501$/, /permission denied/i);
      await assertRejected(c, "sp_rba",  `SELECT reviewed_by_admin FROM public.couriers WHERE id = $1`, [IDS.courA], /^42501$/, /permission denied/i);
      await assertRejected(c, "sp_star", `SELECT * FROM public.couriers WHERE id = $1`, [IDS.courA], /^42501$/, /permission denied/i);

      // Safe columns allowed (only own row visible)
      const safe = await c.query<{ id: string; courier_status: string; is_online: boolean }>(
        `SELECT id, courier_status::text, is_online, current_zone, trust_tier, total_earnings_usd FROM public.couriers`
      );
      assert.deepEqual(safe.rows.map((r) => r.id), [IDS.courA]);
      assert.equal(safe.rows[0].courier_status, "approved");

      // Positive tests: all 3 permitted UPDATE columns (is_online, transport_mode, current_zone) succeed
      const upd = await c.query<{ is_online: boolean; transport_mode: string; current_zone: string }>(
        `UPDATE public.couriers
         SET is_online = TRUE, transport_mode = 'bike', current_zone = 'South'
         WHERE id = $1
         RETURNING is_online, transport_mode, current_zone`,
        [IDS.courA]
      );
      assert.deepEqual(upd.rows[0], { is_online: true, transport_mode: "bike", current_zone: "South" });

      // Negative tests (P2-1): all 9 sensitive/server-controlled columns rejected at ACL layer (42501)
      const blockedUpdates: Array<[string, string, unknown[]]> = [
        ["sp_u_ca",   `UPDATE public.couriers SET created_at = '2000-01-01T00:00:00Z' WHERE id = $1`, [IDS.courA]],
        ["sp_u_cs",   `UPDATE public.couriers SET courier_status = 'suspended' WHERE id = $1`, [IDS.courA]],
        ["sp_u_dob",  `UPDATE public.couriers SET date_of_birth = '1995-05-05' WHERE id = $1`, [IDS.courA]],
        ["sp_u_av",   `UPDATE public.couriers SET age_verified_at = NOW() WHERE id = $1`, [IDS.courA]],
        ["sp_u_leg",  `UPDATE public.couriers SET legal_eligibility_declared = FALSE WHERE id = $1`, [IDS.courA]],
        ["sp_u_debt", `UPDATE public.couriers SET courier_unpaid_debt = 0 WHERE id = $1`, [IDS.courA]],
        ["sp_u_susp", `UPDATE public.couriers SET courier_suspended_until = NULL WHERE id = $1`, [IDS.courA]],
        ["sp_u_rba",  `UPDATE public.couriers SET reviewed_by_admin = NULL WHERE id = $1`, [IDS.courA]],
        ["sp_u_rn",   `UPDATE public.couriers SET review_note = 'tampered' WHERE id = $1`, [IDS.courA]],
      ];
      for (const [sp, sql, params] of blockedUpdates) {
        await assertRejected(c, sp, sql, params, /^42501$/, /permission denied/i);
      }
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }

    // Backend API: courier self-endpoints must NOT expose reviewNote / review_note / date_of_birth
    const meRes = await req(srv.url, "/api/couriers/me", { token: "tok-sa" });
    assert.equal(meRes.status, 200);
    const meCour = meRes.body.courier as Record<string, unknown>;
    assert.equal("reviewNote" in meCour, false);
    assert.equal("review_note" in meCour, false);
    assert.equal("date_of_birth" in meCour, false);
    assert.equal("dateOfBirth" in meCour, false);

    const stRes = await req(srv.url, "/api/state", { token: "tok-sa" });
    assert.equal(stRes.status, 200);
    const myCour = stRes.body.myCourier as Record<string, unknown>;
    assert.equal("reviewNote" in myCour, false);
    assert.equal("review_note" in myCour, false);

    // Admin endpoint STILL returns reviewNote & ageYears
    const admRes = await req(srv.url, "/api/admin/couriers/applications", { token: "tok-admin" });
    assert.equal(admRes.status, 200);
    const apps = admRes.body.applications as Array<Record<string, unknown>>;
    const appA = apps.find((a) => a.id === IDS.courA);
    assert.ok(appA);
    assert.equal(appA.reviewNote, "INTERNAL-ADMIN-NOTE-SECRET");
    assert.equal(appA.isAdult, true);
    assert.equal("date_of_birth" in appA, false);
  });

  it("4. Multi-connection concurrency: in-flight delivery unblocked by suspension; concurrent assign serializes safely", async () => {
    const tx1 = await pool.connect();
    const tx2 = await pool.connect();
    try {
      // Setup: ordB2 assigned & picked_up by courA (ordB2 owned by studB)
      await pool.query(
        `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`,
        [IDS.ordB2, IDS.courA]
      );
      await pool.query(`UPDATE public.orders SET status = 'picked_up' WHERE id = $1`, [IDS.ordB2]);

      // A) tx1 holds FOR UPDATE lock on courA (suspending it), while tx2 completes in-flight picked_up -> delivered
      await tx1.query("BEGIN");
      await tx1.query("SET LOCAL lock_timeout = '3s'");
      await tx1.query("SET LOCAL statement_timeout = '5s'");
      await tx1.query(
        `UPDATE public.couriers
         SET courier_status = 'suspended', courier_unpaid_debt = 5.00, courier_suspended_until = NOW() + INTERVAL '7 days'
         WHERE id = $1`,
        [IDS.courA]
      );

      await tx2.query("BEGIN");
      await tx2.query("SET LOCAL lock_timeout = '3s'");
      await tx2.query("SET LOCAL statement_timeout = '5s'");
      // Because v_assigning_courier = FALSE skips FOR SHARE, tx2 MUST NOT block on tx1's lock on courA
      const delRes = await tx2.query(
        `UPDATE public.orders SET status = 'delivered' WHERE id = $1 RETURNING status::text`,
        [IDS.ordB2]
      );
      assert.equal(delRes.rows[0].status, "delivered");
      await tx2.query("ROLLBACK");
      await tx1.query("ROLLBACK");

      // B) tx1 suspends courA; tx2 concurrently attempts to assign ordB1 to courA -> waits on FOR SHARE, then fails with 23514 after tx1 commits
      await tx1.query("BEGIN");
      await tx1.query("SET LOCAL lock_timeout = '3s'");
      await tx1.query("SET LOCAL statement_timeout = '5s'");
      await tx1.query(
        `UPDATE public.couriers
         SET courier_status = 'suspended', courier_unpaid_debt = 5.00, courier_suspended_until = NOW() + INTERVAL '7 days'
         WHERE id = $1`,
        [IDS.courA]
      );

      await tx2.query("BEGIN");
      await tx2.query("SET LOCAL lock_timeout = '3s'");
      await tx2.query("SET LOCAL statement_timeout = '5s'");
      const assignPromise = tx2
        .query(`UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB1, IDS.courA])
        .then(() => ({ ok: true as const, code: "", message: "" }))
        .catch((err: unknown) => {
          const e = err as { code?: string; message?: string };
          return { ok: false as const, code: e.code ?? "", message: e.message ?? "" };
        });

      await new Promise((r) => setTimeout(r, 80));
      await tx1.query("COMMIT");

      const assignOutcome = await assignPromise;
      await tx2.query("ROLLBACK").catch(() => {});
      assert.equal(assignOutcome.ok, false);
      assert.equal(assignOutcome.code, "23514");
      assert.match(assignOutcome.message, /only approved couriers/i);
    } finally {
      await tx1.query("ROLLBACK").catch(() => {});
      await tx2.query("ROLLBACK").catch(() => {});
      tx1.release();
      tx2.release();
      // Restore fixtures via legal lifecycle transitions only (never picked_up -> confirmed)
      await pool.query(
        `UPDATE public.couriers
         SET courier_status = 'approved', courier_unpaid_debt = 0, courier_suspended_until = NULL
         WHERE id = $1`,
        [IDS.courA]
      );
      await pool.query(
        `UPDATE public.orders SET status = 'delivered' WHERE id = $1 AND status = 'picked_up'`,
        [IDS.ordB2]
      );
    }
  });
});
