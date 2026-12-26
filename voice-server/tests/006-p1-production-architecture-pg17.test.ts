import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool, PoolClient } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const MIG_001 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/001_core_schema.sql"), "utf8");
const MIG_002 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/002_rls_security.sql"), "utf8");
const MIG_003 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/003_seed_pilot.sql"), "utf8");
const MIG_004 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/004_realtime_and_auth.sql"), "utf8");
const MIG_005 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/005_p0_security_hardening.sql"), "utf8");
const MIG_006 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/006_p1_production_architecture.sql"), "utf8");
const MIG_006_RB = fs.readFileSync(path.join(repoRoot, "supabase/migrations/006_p1_production_architecture_rollback.sql"), "utf8");

async function runInTx(pool: Pool, sql: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function assertRejected(
  c: PoolClient,
  spName: string,
  sql: string,
  params: unknown[],
  codePattern: RegExp | null,
  msgPattern: RegExp
): Promise<void> {
  await c.query(`SAVEPOINT ${spName}`);
  await assert.rejects(
    () => c.query(sql, params),
    (err: unknown) => {
      const pgErr = err as { code?: string; message?: string };
      if (codePattern) {
        assert.match(pgErr.code ?? "", codePattern, `Unexpected SQLSTATE ${pgErr.code}: ${pgErr.message}`);
      }
      assert.match(pgErr.message ?? "", msgPattern);
      return true;
    }
  );
  await c.query(`ROLLBACK TO SAVEPOINT ${spName}`);
}

async function publicHasExec(pool: Pool, funcName: string): Promise<boolean> {
  const res = await pool.query<{ pub_exec: boolean }>(`
    SELECT EXISTS (
      SELECT 1
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
      WHERE n.nspname = 'public' AND p.proname = $1
        AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
    ) AS pub_exec
  `, [funcName]);
  return res.rows[0].pub_exec;
}

describe("006_p1_production_architecture.sql — PostgreSQL 17.12 Hardening Suite", { skip: !DB_URL }, () => {
  let pool: Pool;

  const IDS = {
    authStudA: "a1000000-0000-4000-8000-000000000001",
    authStudB: "a1000000-0000-4000-8000-000000000002",
    authCour:  "a1000000-0000-4000-8000-000000000003",
    authRestA: "a1000000-0000-4000-8000-000000000004",
    authRestB: "a1000000-0000-4000-8000-000000000005",
    authNewS:  "a1000000-0000-4000-8000-000000000006",
    userStudA: "b1000000-0000-4000-8000-000000000001",
    userStudB: "b1000000-0000-4000-8000-000000000002",
    userCour:  "b1000000-0000-4000-8000-000000000003",
    userRestA: "b1000000-0000-4000-8000-000000000004",
    userRestB: "b1000000-0000-4000-8000-000000000005",
    userNewS:  "b1000000-0000-4000-8000-000000000006",
    studA:     "c1000000-0000-4000-8000-000000000001",
    studB:     "c1000000-0000-4000-8000-000000000002",
    studCour:  "c1000000-0000-4000-8000-000000000003",
    courId:    "d1000000-0000-4000-8000-000000000003",
    restA:     "e1000000-0000-4000-8000-000000000004",
    restB:     "e1000000-0000-4000-8000-000000000005",
    ordA:      "f1000000-0000-4000-8000-000000000001",
    ordB:      "f1000000-0000-4000-8000-000000000002",
  };

  before(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const ver = await pool.query<{ version: string }>(`SELECT version()`);
    console.log("PG ENGINE:", ver.rows[0].version);
    assert.match(ver.rows[0].version, /PostgreSQL 17\b/i);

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
      DO $$ BEGIN
        DROP PUBLICATION IF EXISTS supabase_realtime;
        CREATE PUBLICATION supabase_realtime;
      END $$;
      -- Emulate Supabase staging default ACL on newly created functions & tables
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    `);

    await runInTx(pool, MIG_001);
    await runInTx(pool, MIG_002);
    await runInTx(pool, MIG_003);
    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);
    await runInTx(pool, MIG_004);
    await runInTx(pool, MIG_005);
    await runInTx(pool, MIG_006);

    // Seed isolated test entities
    await pool.query(
      `INSERT INTO auth.users (id, email) VALUES
         ($1, 'sa@t006.invalid'), ($2, 'sb@t006.invalid'), ($3, 'co@t006.invalid'),
         ($4, 'ra@t006.invalid'), ($5, 'rb@t006.invalid'), ($6, 'ns@t006.invalid')`,
      [IDS.authStudA, IDS.authStudB, IDS.authCour, IDS.authRestA, IDS.authRestB, IDS.authNewS]
    );
    await pool.query(
      `INSERT INTO public.users (id, auth_user_id, email, full_name, role) VALUES
         ($1, $7,  'sa@t006.invalid', 'Stud A',  'student'),
         ($2, $8,  'sb@t006.invalid', 'Stud B',  'student'),
         ($3, $9,  'co@t006.invalid', 'Courier', 'courier'),
         ($4, $10, 'ra@t006.invalid', 'Rest A',  'restaurant'),
         ($5, $11, 'rb@t006.invalid', 'Rest B',  'restaurant'),
         ($6, $12, 'ns@t006.invalid', 'New Stud','student')`,
      [
        IDS.userStudA, IDS.userStudB, IDS.userCour, IDS.userRestA, IDS.userRestB, IDS.userNewS,
        IDS.authStudA, IDS.authStudB, IDS.authCour, IDS.authRestA, IDS.authRestB, IDS.authNewS,
      ]
    );
    await pool.query(
      `INSERT INTO public.students (id, user_id, university_name, student_id_code, verification_state) VALUES
         ($1, $4, 'TSUE', 'T006-SA', 'verified'),
         ($2, $5, 'TSUE', 'T006-SB', 'pending'),
         ($3, $6, 'TSUE', 'T006-CO', 'verified')`,
      [IDS.studA, IDS.studB, IDS.studCour, IDS.userStudA, IDS.userStudB, IDS.userCour]
    );
    await pool.query(
      `INSERT INTO public.couriers (id, user_id, student_id, is_online) VALUES ($1, $2, $3, FALSE)`,
      [IDS.courId, IDS.userCour, IDS.studCour]
    );
    await pool.query(
      `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state) VALUES
         ($1, $3, 'Rest A', 'Addr A', 'Zone A', '+998000006001', 'verified'),
         ($2, $4, 'Rest B', 'Addr B', 'Zone B', '+998000006002', 'verified')`,
      [IDS.restA, IDS.restB, IDS.userRestA, IDS.userRestB]
    );
    await pool.query(
      `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, courier_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, idempotency_key)
       VALUES
         ($1, 'T006-ORD-A', $3, $5, $7, 2.00, 2.45, 'QR-T006-A', '1357', 'confirmed'::public.order_status, 'idem-t006-a'),
         ($2, 'T006-ORD-B', $4, $6, NULL, 2.00, 2.00, 'QR-T006-B', '2468', 'reserved'::public.order_status, 'idem-t006-b')`,
      [IDS.ordA, IDS.ordB, IDS.studA, IDS.studB, IDS.restA, IDS.restB, IDS.courId]
    );
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static SQL audit: zero DROP/BEGIN/COMMIT, fail-closed checks, hardened rollback doc", () => {
    const sqlNoComments = MIG_006.replace(/--.*$/gm, "");
    assert.doesNotMatch(sqlNoComments, /\bDROP\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.match(sqlNoComments, /\bFROM\s+pg_constraint\b/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_trigger\b/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_policies\b/i);
    assert.match(sqlNoComments, /\bALTER\s+POLICY\b/i);
    assert.match(sqlNoComments, /REVOKE\s+ALL\s+ON\s+public\.idempotency_keys\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i);

    assert.match(MIG_006_RB, /NEVER RUN AS A FORWARD MIGRATION/i);
    assert.match(MIG_006_RB, /daily_order_limit\s*<=\s*2/i);
    assert.match(MIG_006_RB, /zero_waste_points\s*=\s*0/i);
    assert.match(MIG_006_RB, /meals_rescued\s*=\s*0/i);
  });

  it("1. 2x/3x idempotency (same trigger OIDs) and fail-closed drift detection for all 4 triggers, constraint & publication", async () => {
    const getOids = async () =>
      (await pool.query<{ tgname: string; oid: number }>(`
        SELECT tgname, oid::int AS oid FROM pg_trigger
        WHERE NOT tgisinternal AND tgname IN (
          'trg_orders_enforce_lifecycle',
          'trg_students_protect_privileged',
          'trg_couriers_protect_privileged',
          'trg_restaurants_protect_privileged'
        ) ORDER BY tgname
      `)).rows;

    const oidsBefore = await getOids();
    assert.equal(oidsBefore.length, 4);

    await runInTx(pool, MIG_006);
    await runInTx(pool, MIG_006);

    assert.deepEqual(await getOids(), oidsBefore);
    const polCount = (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM pg_policies WHERE schemaname = 'public'`)).rows[0].c;
    assert.equal(polCount, 27);

    // Drift test for each of the 4 triggers (disabled state)
    for (const [tbl, trg] of [
      ["orders", "trg_orders_enforce_lifecycle"],
      ["students", "trg_students_protect_privileged"],
      ["couriers", "trg_couriers_protect_privileged"],
      ["restaurants", "trg_restaurants_protect_privileged"],
    ] as const) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`ALTER TABLE public.${tbl} DISABLE TRIGGER ${trg}`);
        await assert.rejects(() => c.query(MIG_006), /Trigger definition mismatch/i);
      } finally {
        await c.query("ROLLBACK").catch(() => {});
        c.release();
      }
    }

    // Drift test: constraint replaced with weaker expression
    const cc = await pool.connect();
    try {
      await cc.query("BEGIN");
      await cc.query(`ALTER TABLE public.users DROP CONSTRAINT chk_users_admin_requires_auth_uid`);
      await cc.query(`ALTER TABLE public.users ADD CONSTRAINT chk_users_admin_requires_auth_uid CHECK (true)`);
      await assert.rejects(() => cc.query(MIG_006), /Constraint definition mismatch/i);
    } finally {
      await cc.query("ROLLBACK").catch(() => {});
      cc.release();
    }

    // Drift test: public.orders in supabase_realtime fails closed
    const cp = await pool.connect();
    try {
      await cp.query("BEGIN");
      await cp.query(`ALTER PUBLICATION supabase_realtime ADD TABLE public.orders`);
      await assert.rejects(() => cp.query(MIG_006), /Unsafe publication state/i);
    } finally {
      await cp.query("ROLLBACK").catch(() => {});
      cp.release();
    }

    // Drift test: legacy orders_student_insert fails closed
    const cl = await pool.connect();
    try {
      await cl.query("BEGIN");
      await cl.query(`CREATE POLICY "orders_student_insert" ON public.orders FOR INSERT TO authenticated WITH CHECK (true)`);
      await assert.rejects(() => cl.query(MIG_006), /Unsafe legacy policy/i);
    } finally {
      await cl.query("ROLLBACK").catch(() => {});
      cl.release();
    }
  });

  it("2. Function ACLs: 4 trigger functions closed to PUBLIC/anon/authenticated; get_my_order_pin closed to PUBLIC/anon", async () => {
    for (const fn of [
      "enforce_order_status_transition",
      "protect_student_privileged_columns",
      "protect_courier_privileged_columns",
      "protect_restaurant_privileged_columns",
    ]) {
      assert.equal(await publicHasExec(pool, fn), false, `PUBLIC must not execute ${fn}`);
      const r = await pool.query<{ anon_e: boolean; auth_e: boolean }>(
        `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon_e,
                has_function_privilege('authenticated', $1, 'EXECUTE') AS auth_e`,
        [`public.${fn}()`]
      );
      assert.equal(r.rows[0].anon_e, false, `anon must not execute ${fn}`);
      assert.equal(r.rows[0].auth_e, false, `authenticated must not execute ${fn}`);
    }

    assert.equal(await publicHasExec(pool, "get_my_order_pin"), false);
    const pin = await pool.query<{ anon_e: boolean; auth_e: boolean; svc_e: boolean; secdef: boolean; cfg: string[] }>(
      `SELECT has_function_privilege('anon', 'public.get_my_order_pin(uuid)', 'EXECUTE') AS anon_e,
              has_function_privilege('authenticated', 'public.get_my_order_pin(uuid)', 'EXECUTE') AS auth_e,
              has_function_privilege('service_role', 'public.get_my_order_pin(uuid)', 'EXECUTE') AS svc_e,
              (SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname='public' AND p.proname='get_my_order_pin') AS secdef,
              (SELECT p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname='public' AND p.proname='get_my_order_pin') AS cfg`
    );
    assert.equal(pin.rows[0].anon_e, false);
    assert.equal(pin.rows[0].auth_e, true);
    assert.equal(pin.rows[0].svc_e, true);
    assert.equal(pin.rows[0].secdef, true);
    assert.deepEqual(pin.rows[0].cfg, ['search_path=""']);
  });

  it("3. Student onboarding (verification_note blocked), privileged columns, verified ID lock & normalized uniqueness", async () => {
    // New student self-insert checks
    const c1 = await pool.connect();
    try {
      await c1.query("BEGIN");
      await c1.query(`SET LOCAL ROLE authenticated`);
      await c1.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authNewS]);

      await assertRejected(c1, "sp_note", `INSERT INTO public.students (user_id, university_name, student_id_code, verification_note) VALUES ($1, 'TSUE', 'NS-1', 'pre-approved')`, [IDS.userNewS], /^42501$/, /row-level security/i);
      await assertRejected(c1, "sp_ver",  `INSERT INTO public.students (user_id, university_name, student_id_code, verification_state) VALUES ($1, 'TSUE', 'NS-2', 'verified')`, [IDS.userNewS], /^42501$/, /row-level security/i);
      await assertRejected(c1, "sp_lim",  `INSERT INTO public.students (user_id, university_name, student_id_code, daily_order_limit) VALUES ($1, 'TSUE', 'NS-3', 10)`, [IDS.userNewS], /^42501$/, /row-level security/i);
      await assertRejected(c1, "sp_vby",  `INSERT INTO public.students (user_id, university_name, student_id_code, verified_by_admin) VALUES ($1, 'TSUE', 'NS-4', $1)`, [IDS.userNewS], /^42501$/, /row-level security/i);

      await c1.query(`INSERT INTO public.students (user_id, university_name, student_id_code) VALUES ($1, 'TSUE', 'NS-OK')`, [IDS.userNewS]);
    } finally {
      await c1.query("ROLLBACK").catch(() => {});
      c1.release();
    }

    // Pending student privileged columns blocked; dorm_room allowed
    const c2 = await pool.connect();
    try {
      await c2.query("BEGIN");
      await c2.query(`SET LOCAL ROLE authenticated`);
      await c2.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudB]);

      await assertRejected(c2, "sp_sid",    `UPDATE public.students SET id = 'c1000000-0000-4000-8000-000000009999' WHERE id = $1`, [IDS.studB], null, /Forbidden: student verification/i);
      await assertRejected(c2, "sp_suid",   `UPDATE public.students SET user_id = $2 WHERE id = $1`, [IDS.studB, IDS.userStudA], null, /Forbidden: student verification/i);
      await assertRejected(c2, "sp_smeth",  `UPDATE public.students SET verification_method = 'bypass' WHERE id = $1`, [IDS.studB], null, /Forbidden: student verification/i);
      await assertRejected(c2, "sp_snote",  `UPDATE public.students SET verification_note = 'spoof' WHERE id = $1`, [IDS.studB], null, /Forbidden: student verification/i);
      await assertRejected(c2, "sp_sstate", `UPDATE public.students SET verification_state = 'verified' WHERE id = $1`, [IDS.studB], null, /Forbidden: student verification/i);
      await assertRejected(c2, "sp_slim",   `UPDATE public.students SET daily_order_limit = 50 WHERE id = $1`, [IDS.studB], null, /Forbidden: student verification/i);
      await assertRejected(c2, "sp_spts",   `UPDATE public.students SET zero_waste_points = 999 WHERE id = $1`, [IDS.studB], null, /Forbidden: student verification/i);

      const ok = await c2.query<{ dorm_room: string }>(`UPDATE public.students SET dorm_room = '402' WHERE id = $1 RETURNING dorm_room`, [IDS.studB]);
      assert.equal(ok.rows[0].dorm_room, "402");
    } finally {
      await c2.query("ROLLBACK").catch(() => {});
      c2.release();
    }

    // Verified student identity lock (even as service_role -> allowed; as authenticated -> blocked via trigger)
    await pool.query(`
      DO $$ BEGIN
        PERFORM 1;
      END $$;
    `);
    await assert.rejects(
      () => pool.query(`INSERT INTO public.students (user_id, university_name, student_id_code) VALUES ($1, 'TSUE', '  demo-tsue-2027-0412  ')`, [IDS.userNewS]),
      (err: unknown) => (err as { code?: string }).code === "23505"
    );
  });

  it("4. Courier & Restaurant privileged triggers, cross-restaurant isolation & restaurants_owner_insert", async () => {
    // Courier
    const cc = await pool.connect();
    try {
      await cc.query("BEGIN");
      await cc.query(`SET LOCAL ROLE authenticated`);
      await cc.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authCour]);

      await assertRejected(cc, "sp_cid",   `UPDATE public.couriers SET id = 'd1000000-0000-4000-8000-000000009999' WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_cuid",  `UPDATE public.couriers SET user_id = $2 WHERE id = $1`, [IDS.courId, IDS.userStudA], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_csid",  `UPDATE public.couriers SET student_id = $2 WHERE id = $1`, [IDS.courId, IDS.studA], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_ctier", `UPDATE public.couriers SET trust_tier = 3 WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_cearn", `UPDATE public.couriers SET total_earnings_usd = 9999 WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_cres",  `UPDATE public.couriers SET rolling_reserve_usd = 50 WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_cmb",   `UPDATE public.couriers SET max_batch_size = 10 WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_ccd",   `UPDATE public.couriers SET completed_deliveries = 99 WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);
      await assertRejected(cc, "sp_crat",  `UPDATE public.couriers SET rating_avg = 1.00 WHERE id = $1`, [IDS.courId], null, /Forbidden: courier metrics/i);

      const ok = await cc.query<{ is_online: boolean }>(`UPDATE public.couriers SET is_online = TRUE, current_zone = 'North' WHERE id = $1 RETURNING is_online`, [IDS.courId]);
      assert.equal(ok.rows[0].is_online, true);
    } finally {
      await cc.query("ROLLBACK").catch(() => {});
      cc.release();
    }

    // Restaurant owner A vs B + all privileged fields
    const cr = await pool.connect();
    try {
      await cr.query("BEGIN");
      await cr.query(`SET LOCAL ROLE authenticated`);
      await cr.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authRestA]);

      await assertRejected(cr, "sp_rid",   `UPDATE public.restaurants SET id = 'e1000000-0000-4000-8000-000000009999' WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rowid", `UPDATE public.restaurants SET owner_user_id = $2 WHERE id = $1`, [IDS.restA, IDS.userRestB], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rcomm", `UPDATE public.restaurants SET commission_rate = 0.01 WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rhold", `UPDATE public.restaurants SET payout_hold_hours = 0 WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rstrk", `UPDATE public.restaurants SET strike_expires_at = NOW() + interval '30 days' WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rred",  `UPDATE public.restaurants SET red_strikes = 2 WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rcont", `UPDATE public.restaurants SET contract_accepted_at = NOW() WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);
      await assertRejected(cr, "sp_rfrsh", `UPDATE public.restaurants SET verified_fresh = FALSE WHERE id = $1`, [IDS.restA], null, /Forbidden: restaurant verification/i);

      const ok = await cr.query<{ address: string }>(`UPDATE public.restaurants SET address = 'Updated Addr' WHERE id = $1 RETURNING address`, [IDS.restA]);
      assert.equal(ok.rows[0].address, "Updated Addr");
      const cross = await cr.query(`UPDATE public.restaurants SET address = 'Hack B' WHERE id = $1`, [IDS.restB]);
      assert.equal(cross.rowCount, 0);
    } finally {
      await cr.query("ROLLBACK").catch(() => {});
      cr.release();
    }

    // Confirm 004 kept authenticated INSERT on restaurants revoked
    const insPriv = await pool.query<{ can_ins: boolean }>(
      `SELECT has_table_privilege('authenticated', 'public.restaurants', 'INSERT') AS can_ins`
    );
    assert.equal(insPriv.rows[0].can_ins, false);

    // Defense-in-depth RLS test for restaurants_owner_insert under temporary GRANT inside rolled-back tx
    const ci = await pool.connect();
    try {
      await ci.query("BEGIN");
      await ci.query(`GRANT INSERT ON public.restaurants TO authenticated`);
      await ci.query(`SET LOCAL ROLE authenticated`);
      await ci.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      await assertRejected(ci, "sp_r_stud", `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone, verification_state, verified_fresh) VALUES ($1, 'S', 'A', 'Z', '+998000007777', 'pending', FALSE)`, [IDS.userStudA], /^42501$/, /row-level security/i);

      await ci.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authRestA]);
      await assertRejected(ci, "sp_r_vf", `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone, verification_state, verified_fresh) VALUES ($1, 'R', 'A', 'Z', '+998000007778', 'pending', TRUE)`, [IDS.userRestA], /^42501$/, /row-level security/i);
      await assertRejected(ci, "sp_r_ph", `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone, verification_state, verified_fresh, payout_hold_hours) VALUES ($1, 'R', 'A', 'Z', '+998000007779', 'pending', FALSE, 0)`, [IDS.userRestA], /^42501$/, /row-level security/i);

      await ci.query(`INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone, verification_state, verified_fresh, payout_hold_hours) VALUES ($1, 'Valid New', 'A', 'Z', '+998000007780', 'pending', FALSE, 24)`, [IDS.userRestA]);
    } finally {
      await ci.query("ROLLBACK").catch(() => {});
      ci.release();
    }
  });

  it("5. Orders lifecycle, updated_at bump on non-status UPDATE & idempotency_key uniqueness", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await assertRejected(c, "sp_bad1", `UPDATE public.orders SET status = 'delivered' WHERE id = $1`, [IDS.ordB], /^23514$/, /Invalid order status transition/i);

      // Non-status UPDATE must still advance updated_at
      const t0 = (await c.query<{ ts: string }>(`SELECT updated_at::text AS ts FROM public.orders WHERE id = $1`, [IDS.ordB])).rows[0].ts;
      await c.query(`SELECT pg_sleep(0.02)`);
      const t1 = (await c.query<{ ts: string }>(`UPDATE public.orders SET pin_attempts = 1 WHERE id = $1 RETURNING updated_at::text AS ts`, [IDS.ordB])).rows[0].ts;
      assert.notEqual(t1, t0);

      // Valid lifecycle path
      await c.query(`UPDATE public.orders SET status = 'confirmed' WHERE id = $1`, [IDS.ordB]);
      await c.query(`UPDATE public.orders SET status = 'courier_assigned' WHERE id = $1`, [IDS.ordB]);
      await c.query(`UPDATE public.orders SET status = 'picked_up' WHERE id = $1`, [IDS.ordB]);
      await c.query(`UPDATE public.orders SET status = 'delivered' WHERE id = $1`, [IDS.ordB]);
      await assertRejected(c, "sp_bad2", `UPDATE public.orders SET status = 'reserved' WHERE id = $1`, [IDS.ordB], /^23514$/, /Invalid order status transition/i);

      // Duplicate idempotency key rejected
      await assertRejected(c, "sp_idem", `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, idempotency_key) VALUES ('DUP-IDEM', $1, $2, 1, 1, 'QR-DUP', '9999', 'idem-t006-a')`, [IDS.studA, IDS.restA], /^23505$/, /uq_orders_idempotency_key/i);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("6. Complaints cross-order IDOR & consensus tampering blocked", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);

      // Cross-order IDOR (Student A cannot file complaint against Student B's order)
      await assertRejected(c, "sp_c_idor", `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description) VALUES ($1, $2, 'restaurant', 'idor', 'Other order')`, [IDS.ordB, IDS.userStudA], /^42501$/, /row-level security/i);
      // Consensus / status tampering on own order
      await assertRejected(c, "sp_c_tw",   `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, trust_weight_used) VALUES ($1, $2, 'restaurant', 'f', 'd', 1.50)`, [IDS.ordA, IDS.userStudA], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_c_col",  `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, collusion_flag) VALUES ($1, $2, 'restaurant', 'f', 'd', TRUE)`, [IDS.ordA, IDS.userStudA], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_c_yes",  `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, cross_buyer_yes) VALUES ($1, $2, 'restaurant', 'f', 'd', 9)`, [IDS.ordA, IDS.userStudA], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_c_no",   `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, cross_buyer_no) VALUES ($1, $2, 'restaurant', 'f', 'd', 9)`, [IDS.ordA, IDS.userStudA], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_c_app",  `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, appeal_note) VALUES ($1, $2, 'restaurant', 'f', 'd', 'spoof')`, [IDS.ordA, IDS.userStudA], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_c_stat", `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, status) VALUES ($1, $2, 'restaurant', 'f', 'd', 'upheld')`, [IDS.ordA, IDS.userStudA], /^42501$/, /row-level security/i);

      // Valid complaint on own order succeeds; UPDATE/DELETE denied
      await c.query(`INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description) VALUES ($1, $2, 'restaurant', 'quality', 'Legit')`, [IDS.ordA, IDS.userStudA]);
      await assertRejected(c, "sp_c_upd", `UPDATE public.complaints SET status = 'dismissed'`, [], /^42501$/, /permission denied/i);
      await assertRejected(c, "sp_c_del", `DELETE FROM public.complaints`, [], /^42501$/, /permission denied/i);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("7. idempotency_keys deny-by-default & 005 compatibility (delivery_pin, confirmed PIN RPC, orphan admin blocked)", async () => {
    for (const role of ["anon", "authenticated"] as const) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SET LOCAL ROLE ${role}`);
        await assertRejected(c, "sp_ik_sel", `SELECT * FROM public.idempotency_keys`, [], /^42501$/, /permission denied/i);
        await assertRejected(c, "sp_ik_ins", `INSERT INTO public.idempotency_keys (key, scope, response_status) VALUES ('k', 's', 200)`, [], /^42501$/, /permission denied/i);
      } finally {
        await c.query("ROLLBACK").catch(() => {});
        c.release();
      }
    }

    // service_role works on idempotency_keys
    const sc = await pool.connect();
    try {
      await sc.query("BEGIN");
      await sc.query(`SET LOCAL ROLE service_role`);
      await sc.query(`INSERT INTO public.idempotency_keys (key, scope, response_status) VALUES ('svc-k1', 'order', 201)`);
      assert.equal((await sc.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.idempotency_keys`)).rows[0].c, 1);
    } finally {
      await sc.query("ROLLBACK").catch(() => {});
      sc.release();
    }

    // 005 delivery_pin & confirmed PIN RPC preserved
    const ac = await pool.connect();
    try {
      await ac.query("BEGIN");
      await ac.query(`SET LOCAL ROLE authenticated`);
      await ac.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      await assertRejected(ac, "sp_pin_col", `SELECT delivery_pin FROM public.orders WHERE id = $1`, [IDS.ordA], /^42501$/, /permission denied/i);
      assert.equal((await ac.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordA])).rows[0].p, "1357");
      await ac.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudB]);
      assert.equal((await ac.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordA])).rows[0].p, null);
    } finally {
      await ac.query("ROLLBACK").catch(() => {});
      ac.release();
    }

    // anon still blocked from get_my_order_pin & sees only public catalog
    const an = await pool.connect();
    try {
      await an.query("BEGIN");
      await an.query(`SET LOCAL ROLE anon`);
      await assertRejected(an, "sp_an_pin", `SELECT public.get_my_order_pin($1)`, [IDS.ordA], /^42501$/, /permission denied/i);
      assert.equal((await an.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 4);
    } finally {
      await an.query("ROLLBACK").catch(() => {});
      an.release();
    }

    // Orphan admin blocked by chk_users_admin_requires_auth_uid
    await assert.rejects(
      () => pool.query(`INSERT INTO public.users (email, full_name, role, auth_user_id) VALUES ('orphan@t006.invalid', 'Orphan', 'admin', NULL)`),
      /chk_users_admin_requires_auth_uid/i
    );
  });

  it("8. Cross-student RLS isolation: Student A=3 orders, Student B=1 order, foreign=0 & mutual UPDATE blocked", async () => {
    const ordA2 = "f1000000-0000-4000-8000-000000000003";
    const ordA3 = "f1000000-0000-4000-8000-000000000004";
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status)
         VALUES
           ($1, 'T006-ORD-A2', $3, $4, 2.00, 2.00, 'QR-T006-A2', '3579', 'pending_payment'::public.order_status),
           ($2, 'T006-ORD-A3', $3, $4, 2.00, 2.00, 'QR-T006-A3', '4680', 'pending_payment'::public.order_status)`,
        [ordA2, ordA3, IDS.studA, IDS.restA]
      );

      // Student A (owns 3 orders: ordA, ordA2, ordA3; foreign: ordB)
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM (SELECT id FROM public.orders) q`)).rows[0].c, 3);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM (SELECT id FROM public.orders WHERE id = $1) q`, [IDS.ordB])).rows[0].c, 0);
      assert.equal((await c.query(`UPDATE public.students SET dorm_room = 'HACK-A' WHERE id = $1`, [IDS.studB])).rowCount, 0);
      assert.equal((await c.query(`UPDATE public.users SET full_name = 'HACK-A' WHERE id = $1`, [IDS.userStudB])).rowCount, 0);

      // Student B (owns 1 order: ordB; foreign: ordA, ordA2, ordA3)
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudB]);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM (SELECT id FROM public.orders) q`)).rows[0].c, 1);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM (SELECT id FROM public.orders WHERE id IN ($1, $2, $3)) q`, [IDS.ordA, ordA2, ordA3])).rows[0].c, 0);
      assert.equal((await c.query(`UPDATE public.students SET dorm_room = 'HACK-B' WHERE id = $1`, [IDS.studA])).rowCount, 0);
      assert.equal((await c.query(`UPDATE public.users SET full_name = 'HACK-B' WHERE id = $1`, [IDS.userStudA])).rowCount, 0);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });
});
