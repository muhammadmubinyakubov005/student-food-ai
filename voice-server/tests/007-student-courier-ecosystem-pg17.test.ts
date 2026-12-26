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
const MIG_007 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/007_student_courier_ecosystem.sql"), "utf8");
const MIG_007_RB = fs.readFileSync(path.join(repoRoot, "supabase/migrations/007_student_courier_ecosystem_rollback.sql"), "utf8");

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
  const res = await pool.query<{ pub_exec: boolean }>(
    `SELECT EXISTS (
       SELECT 1
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
       WHERE n.nspname = 'public' AND p.proname = $1
         AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
     ) AS pub_exec`,
    [funcName]
  );
  return res.rows[0].pub_exec;
}

describe("007_student_courier_ecosystem.sql — PostgreSQL 17.12 Security Suite", { skip: !DB_URL }, () => {
  let pool: Pool;

  const IDS = {
    authAdmin: "a7000000-0000-4000-8000-000000000000",
    authStudA: "a7000000-0000-4000-8000-000000000001", // verified 21yo approved courier
    authStudB: "a7000000-0000-4000-8000-000000000002", // verified 20yo pending courier
    authStudC: "a7000000-0000-4000-8000-000000000003", // verified 22yo rejected courier
    authStudD: "a7000000-0000-4000-8000-000000000004", // verified 22yo suspended courier
    authMinor: "a7000000-0000-4000-8000-000000000005", // verified 17yo (underage)
    authUnver: "a7000000-0000-4000-8000-000000000006", // pending student verification
    authRestA: "a7000000-0000-4000-8000-000000000007",
    userAdmin: "b7000000-0000-4000-8000-000000000000",
    userStudA: "b7000000-0000-4000-8000-000000000001",
    userStudB: "b7000000-0000-4000-8000-000000000002",
    userStudC: "b7000000-0000-4000-8000-000000000003",
    userStudD: "b7000000-0000-4000-8000-000000000004",
    userMinor: "b7000000-0000-4000-8000-000000000005",
    userUnver: "b7000000-0000-4000-8000-000000000006",
    userRestA: "b7000000-0000-4000-8000-000000000007",
    studA:     "c7000000-0000-4000-8000-000000000001",
    studB:     "c7000000-0000-4000-8000-000000000002",
    studC:     "c7000000-0000-4000-8000-000000000003",
    studD:     "c7000000-0000-4000-8000-000000000004",
    studMinor: "c7000000-0000-4000-8000-000000000005",
    studUnver: "c7000000-0000-4000-8000-000000000006",
    courA:     "d7000000-0000-4000-8000-000000000001",
    courB:     "d7000000-0000-4000-8000-000000000002",
    courC:     "d7000000-0000-4000-8000-000000000003",
    courD:     "d7000000-0000-4000-8000-000000000004",
    restA:     "e7000000-0000-4000-8000-000000000007",
    ordA:      "f7000000-0000-4000-8000-000000000001",
    ordB:      "f7000000-0000-4000-8000-000000000002",
    ordC:      "f7000000-0000-4000-8000-000000000003",
    ordD:      "f7000000-0000-4000-8000-000000000004",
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
    // Simulate seed courier being online before 007 normalization
    await pool.query(`UPDATE public.couriers SET is_online = TRUE`);
    await runInTx(pool, MIG_007);

    // Seed isolated synthetic fixtures
    await pool.query(
      `INSERT INTO auth.users (id, email) VALUES
         ($1, 'adm@t007.invalid'), ($2, 'sa@t007.invalid'), ($3, 'sb@t007.invalid'),
         ($4, 'sc@t007.invalid'), ($5, 'sd@t007.invalid'), ($6, 'mi@t007.invalid'),
         ($7, 'uv@t007.invalid'), ($8, 'ra@t007.invalid')`,
      [IDS.authAdmin, IDS.authStudA, IDS.authStudB, IDS.authStudC, IDS.authStudD, IDS.authMinor, IDS.authUnver, IDS.authRestA]
    );
    await pool.query(
      `INSERT INTO public.users (id, auth_user_id, email, full_name, role) VALUES
         ($1, $9,  'adm@t007.invalid', 'Admin',    'admin'),
         ($2, $10, 'sa@t007.invalid',  'Stud A',   'student'),
         ($3, $11, 'sb@t007.invalid',  'Stud B',   'student'),
         ($4, $12, 'sc@t007.invalid',  'Stud C',   'student'),
         ($5, $13, 'sd@t007.invalid',  'Stud D',   'student'),
         ($6, $14, 'mi@t007.invalid',  'Minor',    'student'),
         ($7, $15, 'uv@t007.invalid',  'Unver',    'student'),
         ($8, $16, 'ra@t007.invalid',  'Rest A',   'restaurant')`,
      [
        IDS.userAdmin, IDS.userStudA, IDS.userStudB, IDS.userStudC, IDS.userStudD, IDS.userMinor, IDS.userUnver, IDS.userRestA,
        IDS.authAdmin, IDS.authStudA, IDS.authStudB, IDS.authStudC, IDS.authStudD, IDS.authMinor, IDS.authUnver, IDS.authRestA,
      ]
    );
    await pool.query(
      `INSERT INTO public.students (id, user_id, university_name, student_id_code, verification_state) VALUES
         ($1, $7,  'TSUE', 'T007-SA', 'verified'),
         ($2, $8,  'TSUE', 'T007-SB', 'verified'),
         ($3, $9,  'TSUE', 'T007-SC', 'verified'),
         ($4, $10, 'TSUE', 'T007-SD', 'verified'),
         ($5, $11, 'TSUE', 'T007-MI', 'verified'),
         ($6, $12, 'TSUE', 'T007-UV', 'pending')`,
      [IDS.studA, IDS.studB, IDS.studC, IDS.studD, IDS.studMinor, IDS.studUnver,
       IDS.userStudA, IDS.userStudB, IDS.userStudC, IDS.userStudD, IDS.userMinor, IDS.userUnver]
    );
    await pool.query(
      `INSERT INTO public.couriers (
         id, user_id, student_id, courier_status, date_of_birth,
         legal_eligibility_declared, terms_version, age_verified_at,
         reviewed_by_admin, reviewed_at, courier_agreement_accepted_at, is_online
       ) VALUES
         ($1, $5, $9,  'approved',  (CURRENT_DATE - INTERVAL '21 years')::date, TRUE, 'v1', NOW(), $13, NOW(), NOW(), FALSE),
         ($2, $6, $10, 'pending',   (CURRENT_DATE - INTERVAL '20 years')::date, TRUE, 'v1', NULL, NULL, NULL, NULL, FALSE),
         ($3, $7, $11, 'rejected',  (CURRENT_DATE - INTERVAL '22 years')::date, TRUE, 'v1', NULL, $13, NOW(), NULL, FALSE),
         ($4, $8, $12, 'suspended', (CURRENT_DATE - INTERVAL '22 years')::date, TRUE, 'v1', NOW(), $13, NOW(), NOW(), FALSE)`,
      [
        IDS.courA, IDS.courB, IDS.courC, IDS.courD,
        IDS.userStudA, IDS.userStudB, IDS.userStudC, IDS.userStudD,
        IDS.studA, IDS.studB, IDS.studC, IDS.studD,
        IDS.userAdmin,
      ]
    );
    await pool.query(
      `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state)
       VALUES ($1, $2, 'Rest A 007', 'Addr A', 'Zone A', '+998000007001', 'verified')`,
      [IDS.restA, IDS.userRestA]
    );
    await pool.query(
      `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, fulfillment_mode)
       VALUES
         ($1, 'T007-ORD-A', $5, $9, 2.00, 2.45, 'QR-T007-A', '1111', 'confirmed'::public.order_status, 'student_delivery'),
         ($2, 'T007-ORD-B', $6, $9, 2.00, 2.45, 'QR-T007-B', '2222', 'confirmed'::public.order_status, 'student_delivery'),
         ($3, 'T007-ORD-C', $7, $9, 2.00, 2.00, 'QR-T007-C', '3333', 'reserved'::public.order_status,  'self_pickup'),
         ($4, 'T007-ORD-D', $8, $9, 2.00, 2.00, 'QR-T007-D', '4444', 'reserved'::public.order_status,  'self_pickup')`,
      [IDS.ordA, IDS.ordB, IDS.ordC, IDS.ordD, IDS.studA, IDS.studB, IDS.studC, IDS.studD, IDS.restA]
    );
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static SQL audit: zero DROP/BEGIN/COMMIT, fail-closed checks, recovery banner on rollback", () => {
    const sqlNoComments = MIG_007.replace(/--.*$/gm, "");
    assert.doesNotMatch(sqlNoComments, /\bDROP\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.match(sqlNoComments, /\bFROM\s+pg_enum\b/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_constraint\b/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_trigger\b/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_policies\b/i);
    assert.match(sqlNoComments, /\bALTER\s+POLICY\b/i);
    assert.match(sqlNoComments, /REVOKE\s+ALL\s+ON\s+public\.couriers\s+FROM\s+PUBLIC,\s*anon/i);

    assert.match(MIG_007_RB, /RECOVERY ARTIFACT ONLY/i);
    assert.match(MIG_007_RB, /NEVER RUN AS A FORWARD MIGRATION/i);
    assert.match(MIG_007_RB, /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.protect_courier_privileged_columns/i);
  });

  it("1. 2x/3x idempotency (identical trigger OIDs) and fail-closed drift detection", async () => {
    const getOids = async () =>
      (await pool.query<{ tgname: string; oid: number }>(
        `SELECT tgname, oid::int AS oid FROM pg_trigger
         WHERE NOT tgisinternal AND tgname IN (
           'trg_orders_prevent_self_delivery',
           'trg_couriers_enforce_eligibility',
           'trg_couriers_protect_privileged'
         ) ORDER BY tgname`
      )).rows;

    const beforeOids = await getOids();
    assert.equal(beforeOids.length, 3);

    await runInTx(pool, MIG_007);
    await runInTx(pool, MIG_007);
    assert.deepEqual(await getOids(), beforeOids);

    const polCount = (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM pg_policies WHERE schemaname = 'public'`)).rows[0].c;
    assert.equal(polCount, 27);

    // Trigger drift detection
    for (const [tbl, trg] of [
      ["orders", "trg_orders_prevent_self_delivery"],
      ["couriers", "trg_couriers_enforce_eligibility"],
      ["couriers", "trg_couriers_protect_privileged"],
    ] as const) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`ALTER TABLE public.${tbl} DISABLE TRIGGER ${trg}`);
        await assert.rejects(() => c.query(MIG_007), /Trigger definition mismatch/i);
      } finally {
        await c.query("ROLLBACK").catch(() => {});
        c.release();
      }
    }

    // Constraint drift detection
    for (const con of ["chk_couriers_unpaid_debt_nonneg", "chk_couriers_non_approved_offline"]) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`ALTER TABLE public.couriers DROP CONSTRAINT ${con}`);
        await c.query(`ALTER TABLE public.couriers ADD CONSTRAINT ${con} CHECK (true)`);
        await assert.rejects(() => c.query(MIG_007), /Constraint definition mismatch/i);
      } finally {
        await c.query("ROLLBACK").catch(() => {});
        c.release();
      }
    }

    // Policy drift detection
    const cp = await pool.connect();
    try {
      await cp.query("BEGIN");
      await cp.query(`ALTER POLICY "couriers_self_update" ON public.couriers USING (true) WITH CHECK (true)`);
      await assert.rejects(() => cp.query(MIG_007), /Policy definition mismatch/i);
    } finally {
      await cp.query("ROLLBACK").catch(() => {});
      cp.release();
    }

    // Realtime publication drift detection (orders and couriers forbidden)
    for (const tbl of ["orders", "couriers"]) {
      const cr = await pool.connect();
      try {
        await cr.query("BEGIN");
        await cr.query(`ALTER PUBLICATION supabase_realtime ADD TABLE public.${tbl}`);
        await assert.rejects(() => cr.query(MIG_007), /Unsafe publication state/i);
      } finally {
        await cr.query("ROLLBACK").catch(() => {});
        cr.release();
      }
    }
  });

  it("2. Function EXECUTE ACLs closed to PUBLIC/anon/authenticated; couriers table ACL least-privilege", async () => {
    for (const fn of [
      "prevent_order_self_delivery",
      "enforce_courier_eligibility",
      "protect_courier_privileged_columns",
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

    const acl = await pool.query<{
      anon_sel: boolean; anon_ins: boolean; anon_upd: boolean; anon_del: boolean; anon_trn: boolean;
      auth_sel: boolean; auth_upd: boolean; auth_ins: boolean; auth_del: boolean; auth_trn: boolean;
    }>(`
      SELECT
        has_table_privilege('anon', 'public.couriers', 'SELECT') AS anon_sel,
        has_table_privilege('anon', 'public.couriers', 'INSERT') AS anon_ins,
        has_table_privilege('anon', 'public.couriers', 'UPDATE') AS anon_upd,
        has_table_privilege('anon', 'public.couriers', 'DELETE') AS anon_del,
        has_table_privilege('anon', 'public.couriers', 'TRUNCATE') AS anon_trn,
        has_table_privilege('authenticated', 'public.couriers', 'SELECT') AS auth_sel,
        has_table_privilege('authenticated', 'public.couriers', 'UPDATE') AS auth_upd,
        has_table_privilege('authenticated', 'public.couriers', 'INSERT') AS auth_ins,
        has_table_privilege('authenticated', 'public.couriers', 'DELETE') AS auth_del,
        has_table_privilege('authenticated', 'public.couriers', 'TRUNCATE') AS auth_trn
    `);
    assert.deepEqual(acl.rows[0], {
      anon_sel: false, anon_ins: false, anon_upd: false, anon_del: false, anon_trn: false,
      auth_sel: true, auth_upd: true, auth_ins: false, auth_del: false, auth_trn: false,
    });
  });

  it("3. Self-delivery & unapproved courier assignment blocked on INSERT and UPDATE", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      // Self-delivery via UPDATE
      await assertRejected(c, "sp_sd_upd", `UPDATE public.orders SET courier_id = $2 WHERE id = $1`, [IDS.ordA, IDS.courA], /^23514$/, /self-delivery is not allowed/i);
      // Self-delivery via INSERT
      await assertRejected(
        c, "sp_sd_ins",
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, courier_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, fulfillment_mode)
         VALUES ('SD-INS', $1, $2, $3, 1, 1.45, 'QR-SD-INS', '5555', 'courier_assigned', 'student_delivery')`,
        [IDS.studA, IDS.restA, IDS.courA], /^23514$/, /self-delivery is not allowed/i
      );
      // Unapproved courier assignment (pending, rejected, suspended) blocked
      for (const [sp, cid] of [["sp_ua_p", IDS.courB], ["sp_ua_r", IDS.courC], ["sp_ua_s", IDS.courD]] as const) {
        await assertRejected(c, sp, `UPDATE public.orders SET courier_id = $2 WHERE id = $1`, [IDS.ordA, cid], /^23514$/, /only approved couriers/i);
      }
      // Valid: approved courier A assigned to Student B's order
      const ok = await c.query<{ courier_id: string }>(
        `UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1 RETURNING courier_id`,
        [IDS.ordB, IDS.courA]
      );
      assert.equal(ok.rows[0].courier_id, IDS.courA);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("4. Age (>= 18), verified student, legal declaration, age_verified_at & student_id ownership enforced", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      // Underage applicant rejected on pending INSERT
      await assertRejected(
        c, "sp_mi_pend",
        `INSERT INTO public.couriers (user_id, student_id, courier_status, date_of_birth, legal_eligibility_declared)
         VALUES ($1, $2, 'pending', (CURRENT_DATE - INTERVAL '17 years')::date, TRUE)`,
        [IDS.userMinor, IDS.studMinor], /^23514$/, /at least 18 years old/i
      );
      // Underage rejected on approved INSERT
      await assertRejected(
        c, "sp_mi_appr",
        `INSERT INTO public.couriers (user_id, student_id, courier_status, date_of_birth, legal_eligibility_declared, age_verified_at)
         VALUES ($1, $2, 'approved', (CURRENT_DATE - INTERVAL '17 years')::date, TRUE, NOW())`,
        [IDS.userMinor, IDS.studMinor], /^23514$/, /age >= 18/i
      );
      // Unverified student rejected on approved INSERT
      await assertRejected(
        c, "sp_uv_appr",
        `INSERT INTO public.couriers (user_id, student_id, courier_status, date_of_birth, legal_eligibility_declared, age_verified_at)
         VALUES ($1, $2, 'approved', (CURRENT_DATE - INTERVAL '20 years')::date, TRUE, NOW())`,
        [IDS.userUnver, IDS.studUnver], /^23514$/, /verified student/i
      );
      // Missing legal_eligibility_declared or age_verified_at rejected on approval
      await assertRejected(
        c, "sp_no_decl",
        `UPDATE public.couriers SET courier_status = 'approved', legal_eligibility_declared = FALSE, age_verified_at = NOW() WHERE id = $1`,
        [IDS.courB], /^23514$/, /legal declaration/i
      );
      await assertRejected(
        c, "sp_no_av",
        `UPDATE public.couriers SET courier_status = 'approved', age_verified_at = NULL WHERE id = $1`,
        [IDS.courB], /^23514$/, /age verification/i
      );
      // Mismatched student_id vs user_id rejected
      await assertRejected(
        c, "sp_mismatch",
        `INSERT INTO public.couriers (user_id, student_id, courier_status) VALUES ($1, $2, 'pending')`,
        [IDS.userMinor, IDS.studUnver], /^23514$/, /must belong to the same user_id/i
      );
      // Valid 18+ verified student approval succeeds
      const ok = await c.query<{ courier_status: string }>(
        `UPDATE public.couriers SET courier_status = 'approved', age_verified_at = NOW() WHERE id = $1 RETURNING courier_status`,
        [IDS.courB]
      );
      assert.equal(ok.rows[0].courier_status, "approved");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("5. Only approved, eligible, unlocked couriers go online; customer mode survives rejected/suspended", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      // pending / rejected / suspended cannot go online even as postgres
      for (const [sp, cid] of [["sp_on_p", IDS.courB], ["sp_on_r", IDS.courC], ["sp_on_s", IDS.courD]] as const) {
        await assertRejected(c, sp, `UPDATE public.couriers SET is_online = TRUE WHERE id = $1`, [cid], /^23514$/, /(only approved|chk_couriers_non_approved_offline)/i);
      }
      // approved with debt or future suspension cannot go online
      await c.query(`SAVEPOINT sp_debt`);
      await c.query(`UPDATE public.couriers SET courier_unpaid_debt = 5.00 WHERE id = $1`, [IDS.courA]);
      await assertRejected(c, "sp_on_debt", `UPDATE public.couriers SET is_online = TRUE WHERE id = $1`, [IDS.courA], /^23514$/, /unlocked couriers/i);
      await c.query(`ROLLBACK TO SAVEPOINT sp_debt`);

      await c.query(`SAVEPOINT sp_susp`);
      await c.query(`UPDATE public.couriers SET courier_suspended_until = NOW() + INTERVAL '7 days' WHERE id = $1`, [IDS.courA]);
      await assertRejected(c, "sp_on_susp", `UPDATE public.couriers SET is_online = TRUE WHERE id = $1`, [IDS.courA], /^23514$/, /unlocked couriers/i);
      await c.query(`ROLLBACK TO SAVEPOINT sp_susp`);

      // Approved eligible courier A CAN go online as authenticated
      await c.query(`SAVEPOINT sp_auth_ok`);
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      const ok = await c.query<{ is_online: boolean }>(`UPDATE public.couriers SET is_online = TRUE, current_zone = 'North' WHERE id = $1 RETURNING is_online`, [IDS.courA]);
      assert.equal(ok.rows[0].is_online, true);
      await c.query(`ROLLBACK TO SAVEPOINT sp_auth_ok`);

      // Rejected (C) and suspended (D) couriers retain active customer access & see own orders
      for (const [authId, ownOrderId] of [[IDS.authStudC, IDS.ordC], [IDS.authStudD, IDS.ordD]] as const) {
        await c.query(`SAVEPOINT sp_cust`);
        await c.query(`SET LOCAL ROLE authenticated`);
        await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [authId]);
        assert.equal((await c.query<{ is_active: boolean }>(`SELECT is_active FROM public.users`)).rows[0].is_active, true);
        const ord = await c.query<{ id: string }>(`SELECT id FROM public.orders`);
        assert.deepEqual(ord.rows.map((r) => r.id), [ownOrderId]);
        // Blocked by RLS from toggling online on non-approved courier row (0 rows)
        assert.equal((await c.query(`UPDATE public.couriers SET is_online = TRUE`)).rowCount, 0);
        await c.query(`ROLLBACK TO SAVEPOINT sp_cust`);
      }
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("6. Authenticated privileged column locks, no INSERT, and cross-courier isolation", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);

      const blockedUpdates: Array<[string, string, unknown[], RegExp]> = [
        ["sp_cs",   `UPDATE public.couriers SET courier_status = 'suspended' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_dob",  `UPDATE public.couriers SET date_of_birth = '1999-01-01' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_leg",  `UPDATE public.couriers SET legal_eligibility_declared = FALSE WHERE id = $1`, [IDS.courA], /Forbidden: courier approval requires/i],
        ["sp_tv",   `UPDATE public.couriers SET terms_version = 'v99' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_av",   `UPDATE public.couriers SET age_verified_at = NOW() + INTERVAL '1 day' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_rev",  `UPDATE public.couriers SET reviewed_by_admin = NULL WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_note", `UPDATE public.couriers SET review_note = 'tampered' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_su",   `UPDATE public.couriers SET courier_suspended_until = NOW() + INTERVAL '1 day' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_sr",   `UPDATE public.couriers SET courier_suspension_reason = 'fake' WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_ud",   `UPDATE public.couriers SET courier_unpaid_debt = 1.00 WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_agr",  `UPDATE public.couriers SET courier_agreement_accepted_at = NULL WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
        ["sp_ern",  `UPDATE public.couriers SET total_earnings_usd = 500 WHERE id = $1`, [IDS.courA], /Forbidden: courier metrics, status, and eligibility/i],
      ];
      for (const [sp, sql, params, msgPat] of blockedUpdates) {
        await assertRejected(c, sp, sql, params, null, msgPat);
      }

      // Direct INSERT denied
      await assertRejected(
        c, "sp_ins",
        `INSERT INTO public.couriers (user_id, student_id) VALUES ($1, $2)`,
        [IDS.userMinor, IDS.studMinor], /^42501$/, /permission denied/i
      );

      // Cross-courier SELECT and UPDATE isolation
      const vis = await c.query<{ id: string }>(`SELECT id FROM public.couriers`);
      assert.deepEqual(vis.rows.map((r) => r.id), [IDS.courA]);
      assert.equal((await c.query(`UPDATE public.couriers SET current_zone = 'Hack' WHERE id = $1`, [IDS.courB])).rowCount, 0);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("7. 001–006 regression compatibility: seed courier normalized, PIN hidden, idempotency_keys closed", async () => {
    // 003 seed courier was forced online before 007 -> 007 must have normalized it offline & pending
    const seed = await pool.query<{ courier_status: string; is_online: boolean }>(
      `SELECT courier_status::text, is_online FROM public.couriers WHERE id NOT IN ($1, $2, $3, $4)`,
      [IDS.courA, IDS.courB, IDS.courC, IDS.courD]
    );
    assert.equal(seed.rows.length, 1);
    assert.equal(seed.rows[0].courier_status, "pending");
    assert.equal(seed.rows[0].is_online, false);

    // 005/006 delivery_pin & PIN RPC & idempotency_keys intact
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`UPDATE public.orders SET courier_id = $2, status = 'courier_assigned' WHERE id = $1`, [IDS.ordB, IDS.courA]);
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudB]);
      await assertRejected(c, "sp_pin_col", `SELECT delivery_pin FROM public.orders WHERE id = $1`, [IDS.ordB], /^42501$/, /permission denied/i);
      assert.equal((await c.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordB])).rows[0].p, "2222");
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      assert.equal((await c.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordB])).rows[0].p, null);
      await assertRejected(c, "sp_ik", `SELECT * FROM public.idempotency_keys`, [], /^42501$/, /permission denied/i);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });
});
