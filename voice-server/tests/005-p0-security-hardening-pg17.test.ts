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
const MIG_005_RB = fs.readFileSync(path.join(repoRoot, "supabase/migrations/005_p0_security_hardening_rollback.sql"), "utf8");
const MIG_006 = fs.readFileSync(path.join(repoRoot, "supabase/migrations/006_p1_production_architecture.sql"), "utf8");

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

describe("005_p0_security_hardening.sql — PostgreSQL 17.12 Verification", { skip: !DB_URL }, () => {
  let pool: Pool;

  const IDS = {
    authOwner: "aa000000-0000-4000-8000-000000000101",
    authOther: "aa000000-0000-4000-8000-000000000102",
    authCour:  "aa000000-0000-4000-8000-000000000103",
    authRest:  "aa000000-0000-4000-8000-000000000104",
    authNew:   "aa000000-0000-4000-8000-000000000105",
    userOwner: "bb000000-0000-4000-8000-000000000101",
    userOther: "bb000000-0000-4000-8000-000000000102",
    userCour:  "bb000000-0000-4000-8000-000000000103",
    userRest:  "bb000000-0000-4000-8000-000000000104",
    studOwner: "cc000000-0000-4000-8000-000000000101",
    studCour:  "cc000000-0000-4000-8000-000000000103",
    courId:    "dd000000-0000-4000-8000-000000000103",
    restId:    "ee000000-0000-4000-8000-000000000104",
    ordActive: "ff000000-0000-4000-8000-000000000201",
    ordDone:   "ff000000-0000-4000-8000-000000000202",
    ordLocked: "ff000000-0000-4000-8000-000000000203",
    ordOld:    "ff000000-0000-4000-8000-000000000204",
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
      -- Emulate Supabase staging default ACL including direct EXECUTE grant to anon on new functions
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
    `);

    await runInTx(pool, MIG_001);
    await runInTx(pool, MIG_002);
    await runInTx(pool, MIG_003);

    // Emulate Supabase default table ACL before 004
    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);

    await runInTx(pool, MIG_004);

    // Seed mixed-case 'Halal' and non-halal foods before 005 runs
    await pool.query(`
      INSERT INTO public.foods (id, restaurant_id, name, allergens, base_price_usd, min_floor_price_usd)
      VALUES
        ('88888888-8888-8888-8888-888888888801', '55555555-5555-5555-5555-555555555501', 'Halal Flatbread', ARRAY[' Halal ', 'gluten'], 3.00, 1.00),
        ('88888888-8888-8888-8888-888888888802', '55555555-5555-5555-5555-555555555502', 'Dairy Nut Tart',  ARRAY['dairy', 'nuts'],     4.00, 1.50);
    `);

    // 1. Apply migration 005 after 001–004
    await runInTx(pool, MIG_005);

    // Seed isolated auth/users/students/couriers/restaurants/orders for behavioral tests
    await pool.query(
      `INSERT INTO auth.users (id, email) VALUES
         ($1, 'owner@t005.invalid'),
         ($2, 'other@t005.invalid'),
         ($3, 'cour@t005.invalid'),
         ($4, 'rest@t005.invalid'),
         ($5, 'new@t005.invalid')`,
      [IDS.authOwner, IDS.authOther, IDS.authCour, IDS.authRest, IDS.authNew]
    );
    await pool.query(
      `INSERT INTO public.users (id, auth_user_id, email, full_name, role) VALUES
         ($1, $5, 'owner@t005.invalid', 'Owner Student', 'student'),
         ($2, $6, 'other@t005.invalid', 'Other Student', 'student'),
         ($3, $7, 'cour@t005.invalid',  'Courier User',  'courier'),
         ($4, $8, 'rest@t005.invalid',  'Rest Owner',    'restaurant')`,
      [IDS.userOwner, IDS.userOther, IDS.userCour, IDS.userRest, IDS.authOwner, IDS.authOther, IDS.authCour, IDS.authRest]
    );
    await pool.query(
      `INSERT INTO public.students (id, user_id, university_name, student_id_code, verification_state) VALUES
         ($1, $2, 'TSUE', 'T005-OWN-1', 'verified'),
         ($3, $4, 'TSUE', 'T005-COU-1', 'verified')`,
      [IDS.studOwner, IDS.userOwner, IDS.studCour, IDS.userCour]
    );
    await pool.query(
      `INSERT INTO public.couriers (id, user_id, student_id, is_online) VALUES ($1, $2, $3, TRUE)`,
      [IDS.courId, IDS.userCour, IDS.studCour]
    );
    await pool.query(
      `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state)
       VALUES ($1, $2, 'T005 Rest', 'Campus 1', 'Zone A', '+998000008888', 'verified')`,
      [IDS.restId, IDS.userRest]
    );
    await pool.query(
      `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, courier_id, fulfillment_mode, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status, pin_locked_until, created_at)
       VALUES
         ($1, 'T005-ACT',  $5, $6, $7, 'student_delivery', 2, 2.45, 'QR-T005-1', '4821', 'picked_up', NULL,                        NOW()),
         ($2, 'T005-DONE', $5, $6, $7, 'student_delivery', 2, 2.45, 'QR-T005-2', '9104', 'delivered', NULL,                        NOW()),
         ($3, 'T005-LOCK', $5, $6, $7, 'student_delivery', 2, 2.45, 'QR-T005-3', '3377', 'picked_up', NOW() + INTERVAL '10 min',   NOW()),
         ($4, 'T005-OLD',  $5, $6, $7, 'student_delivery', 2, 2.45, 'QR-T005-4', '5519', 'picked_up', NULL,                        NOW() - INTERVAL '25 hours')`,
      [IDS.ordActive, IDS.ordDone, IDS.ordLocked, IDS.ordOld, IDS.studOwner, IDS.restId, IDS.courId]
    );
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static SQL audit: zero DROP/BEGIN/COMMIT, fail-closed checks, hardened rollback artifact", () => {
    const sqlNoComments = MIG_005.replace(/--.*$/gm, "");
    assert.doesNotMatch(sqlNoComments, /\bDROP\b/i);
    assert.doesNotMatch(sqlNoComments, /\bDELETE\s+FROM\b/i);
    assert.doesNotMatch(sqlNoComments, /\bTRUNCATE\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.match(sqlNoComments, /\bFROM\s+pg_policies\b/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_trigger\b/i);
    assert.match(sqlNoComments, /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.get_my_order_pin\(UUID\)\s+FROM\s+PUBLIC,\s*anon/i);
    assert.match(sqlNoComments, /GRANT\s+EXECUTE\s+ON\s+FUNCTION\s+public\.get_my_order_pin\(UUID\)\s+TO\s+authenticated,\s*service_role/i);
    assert.match(sqlNoComments, /REVOKE\s+ALL\s+ON\s+FUNCTION\s+public\.protect_user_privileged_columns\(\)\s+FROM\s+PUBLIC,\s*anon,\s*authenticated/i);

    // Rollback must preserve all 004 restrictions and warn never to run forward
    assert.match(MIG_005_RB, /NEVER RUN AS A FORWARD MIGRATION/i);
    assert.match(MIG_005_RB, /trust_weight\s*=\s*1\.00/i);
    assert.match(MIG_005_RB, /suspension_reason\s+IS\s+NULL/i);
    assert.match(MIG_005_RB, /role\s+IN\s*\('student',\s*'restaurant',\s*'courier'\)/i);
  });

  it("1. users_self_insert retains all 004 restrictions (blocks admin, trust_weight, suspension_reason, cross-UID)", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authNew]);

      await assertRejected(c, "sp_adm", `INSERT INTO public.users (auth_user_id, email, full_name, role) VALUES ($1, 'adm@t005.invalid', 'A', 'admin')`, [IDS.authNew], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_tw",  `INSERT INTO public.users (auth_user_id, email, full_name, role, trust_weight) VALUES ($1, 'tw@t005.invalid', 'T', 'student', 1.50)`, [IDS.authNew], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_sr",  `INSERT INTO public.users (auth_user_id, email, full_name, role, suspension_reason) VALUES ($1, 'sr@t005.invalid', 'S', 'student', 'spoofed')`, [IDS.authNew], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_act", `INSERT INTO public.users (auth_user_id, email, full_name, role, is_active) VALUES ($1, 'ac@t005.invalid', 'I', 'student', FALSE)`, [IDS.authNew], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_dbt", `INSERT INTO public.users (auth_user_id, email, full_name, role, unpaid_debt) VALUES ($1, 'db@t005.invalid', 'D', 'student', 10.00)`, [IDS.authNew], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_su",  `INSERT INTO public.users (auth_user_id, email, full_name, role, suspended_until) VALUES ($1, 'su@t005.invalid', 'U', 'student', NOW())`, [IDS.authNew], /^42501$/, /row-level security/i);
      await assertRejected(c, "sp_xid", `INSERT INTO public.users (auth_user_id, email, full_name, role) VALUES ($1, 'xb@t005.invalid', 'X', 'student')`, [IDS.authOther], /^42501$/, /row-level security/i);

      const ok = await c.query<{ id: string }>(
        `INSERT INTO public.users (auth_user_id, email, full_name, role) VALUES ($1, 'ok@t005.invalid', 'Valid New', 'student') RETURNING id`,
        [IDS.authNew]
      );
      assert.ok(ok.rows[0].id);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("2. protect_user_privileged_columns blocks all 8 protected columns while allowing legitimate profile updates", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authOwner]);

      await assertRejected(c, "sp_role", `UPDATE public.users SET role = 'admin' WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_act",  `UPDATE public.users SET is_active = FALSE WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_debt", `UPDATE public.users SET unpaid_debt = 100 WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_su",   `UPDATE public.users SET suspended_until = NOW() WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_sr",   `UPDATE public.users SET suspension_reason = 'fake' WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_tw",   `UPDATE public.users SET trust_weight = 1.50 WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_id",   `UPDATE public.users SET id = 'bb000000-0000-4000-8000-000000009999' WHERE id = $1`, [IDS.userOwner], null, /Forbidden: privileged user columns/i);
      await assertRejected(c, "sp_auid", `UPDATE public.users SET auth_user_id = $2 WHERE id = $1`, [IDS.userOwner, IDS.authOther], null, /Forbidden: privileged user columns/i);

      // Legitimate non-privileged profile update succeeds
      const upd = await c.query<{ full_name: string; phone: string }>(
        `UPDATE public.users SET full_name = 'Updated Student', phone = '+998000009911' WHERE id = $1 RETURNING full_name, phone`,
        [IDS.userOwner]
      );
      assert.equal(upd.rows[0].full_name, "Updated Student");
      assert.equal(upd.rows[0].phone, "+998000009911");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }

    // service_role can update privileged columns legitimately (rolled back)
    const sc = await pool.connect();
    try {
      await sc.query("BEGIN");
      await sc.query(`SET LOCAL ROLE service_role`);
      const upd = await sc.query<{ trust_weight: string }>(
        `UPDATE public.users SET trust_weight = 1.25 WHERE id = $1 RETURNING trust_weight`,
        [IDS.userOwner]
      );
      assert.equal(upd.rows[0].trust_weight, "1.25");
    } finally {
      await sc.query("ROLLBACK").catch(() => {});
      sc.release();
    }
  });

  it("3. Idempotency (same trigger OID) & fail-closed drift detection for trigger and policy", async () => {
    const beforeOid = (await pool.query<{ oid: number }>(
      `SELECT oid::int AS oid FROM pg_trigger WHERE tgname = 'trg_users_protect_privileged' AND NOT tgisinternal`
    )).rows[0].oid;

    await runInTx(pool, MIG_005);
    await runInTx(pool, MIG_005);

    const afterOid = (await pool.query<{ oid: number }>(
      `SELECT oid::int AS oid FROM pg_trigger WHERE tgname = 'trg_users_protect_privileged' AND NOT tgisinternal`
    )).rows[0].oid;
    assert.equal(afterOid, beforeOid, "Exact trigger must be left untouched (same OID)");

    const polCount = (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM pg_policies WHERE schemaname = 'public'`)).rows[0].c;
    assert.equal(polCount, 24);

    // Trigger drift: column-filtered trigger (missing other protected cols) fails closed
    const c1 = await pool.connect();
    try {
      await c1.query("BEGIN");
      await c1.query(`DROP TRIGGER trg_users_protect_privileged ON public.users`);
      await c1.query(`CREATE TRIGGER trg_users_protect_privileged BEFORE UPDATE OF role ON public.users FOR EACH ROW EXECUTE FUNCTION public.protect_user_privileged_columns()`);
      await assert.rejects(() => c1.query(MIG_005), /Trigger definition mismatch/i);
    } finally {
      await c1.query("ROLLBACK").catch(() => {});
      c1.release();
    }

    // Trigger drift: disabled trigger fails closed
    const c2 = await pool.connect();
    try {
      await c2.query("BEGIN");
      await c2.query(`ALTER TABLE public.users DISABLE TRIGGER trg_users_protect_privileged`);
      await assert.rejects(() => c2.query(MIG_005), /Trigger definition mismatch/i);
    } finally {
      await c2.query("ROLLBACK").catch(() => {});
      c2.release();
    }

    // Policy drift: missing trust_weight/suspension_reason fails closed
    const c3 = await pool.connect();
    try {
      await c3.query("BEGIN");
      await c3.query(`DROP POLICY "users_self_insert" ON public.users`);
      await c3.query(`CREATE POLICY "users_self_insert" ON public.users FOR INSERT TO authenticated WITH CHECK (auth_user_id = (SELECT auth.uid()) AND role IN ('student','restaurant','courier') AND is_active = TRUE AND unpaid_debt = 0 AND suspended_until IS NULL)`);
      await assert.rejects(() => c3.query(MIG_005), /Policy definition mismatch/i);
    } finally {
      await c3.query("ROLLBACK").catch(() => {});
      c3.release();
    }
  });

  it("4. Function privileges, delivery_pin secrecy, get_my_order_pin authorization & 004 anon grants preserved", async () => {
    // Check get_my_order_pin privileges (including PUBLIC grantee=0 check via aclexplode)
    const pinPrivs = await pool.query<{
      anon_exec: boolean;
      auth_exec: boolean;
      svc_exec: boolean;
      pub_exec: boolean;
      secdef: boolean;
      config: string[] | null;
    }>(`
      SELECT
        has_function_privilege('anon',          'public.get_my_order_pin(uuid)', 'EXECUTE') AS anon_exec,
        has_function_privilege('authenticated', 'public.get_my_order_pin(uuid)', 'EXECUTE') AS auth_exec,
        has_function_privilege('service_role',  'public.get_my_order_pin(uuid)', 'EXECUTE') AS svc_exec,
        EXISTS (
          SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE n.nspname = 'public' AND p.proname = 'get_my_order_pin'
            AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
        ) AS pub_exec,
        (SELECT p.prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'get_my_order_pin') AS secdef,
        (SELECT p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'get_my_order_pin') AS config
    `);
    assert.equal(pinPrivs.rows[0].anon_exec, false);
    assert.equal(pinPrivs.rows[0].pub_exec, false);
    assert.equal(pinPrivs.rows[0].auth_exec, true);
    assert.equal(pinPrivs.rows[0].svc_exec, true);
    assert.equal(pinPrivs.rows[0].secdef, true);
    assert.deepEqual(pinPrivs.rows[0].config, ['search_path=""']);

    // Trigger function must NOT be directly executable by PUBLIC, anon, or authenticated
    const trigFnPrivs = await pool.query<{ anon_exec: boolean; auth_exec: boolean; pub_exec: boolean }>(`
      SELECT
        has_function_privilege('anon',          'public.protect_user_privileged_columns()', 'EXECUTE') AS anon_exec,
        has_function_privilege('authenticated', 'public.protect_user_privileged_columns()', 'EXECUTE') AS auth_exec,
        EXISTS (
          SELECT 1
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
          WHERE n.nspname = 'public' AND p.proname = 'protect_user_privileged_columns'
            AND a.grantee = 0 AND a.privilege_type = 'EXECUTE'
        ) AS pub_exec
    `);
    assert.equal(trigFnPrivs.rows[0].anon_exec, false);
    assert.equal(trigFnPrivs.rows[0].auth_exec, false);
    assert.equal(trigFnPrivs.rows[0].pub_exec, false);

    // anon cannot execute get_my_order_pin or protect_user_privileged_columns, and keeps catalog SELECT only
    const ac = await pool.connect();
    try {
      await ac.query("BEGIN");
      await ac.query(`SET LOCAL ROLE anon`);
      await assertRejected(ac, "sp_anon_pin", `SELECT public.get_my_order_pin($1)`, [IDS.ordActive], /^42501$/, /permission denied/i);
      await assertRejected(ac, "sp_anon_tfn", `SELECT public.protect_user_privileged_columns()`, [], /^42501$/, /permission denied/i);
      assert.equal((await ac.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.restaurants`)).rows[0].c, 4);
      assert.equal((await ac.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 4);
      await assertRejected(ac, "sp_anon_ord", `SELECT * FROM public.orders`, [], /^42501$/, /permission denied/i);
    } finally {
      await ac.query("ROLLBACK").catch(() => {});
      ac.release();
    }

    // Owning student: direct SELECT delivery_pin denied; RPC returns PIN only for active, unlocked, <24h order
    const oc = await pool.connect();
    try {
      await oc.query("BEGIN");
      await oc.query(`SET LOCAL ROLE authenticated`);
      await oc.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authOwner]);

      await assertRejected(oc, "sp_dir_pin", `SELECT delivery_pin FROM public.orders WHERE id = $1`, [IDS.ordActive], /^42501$/, /permission denied/i);
      await assertRejected(oc, "sp_own_tfn", `SELECT public.protect_user_privileged_columns()`, [], /^42501$/, /permission denied/i);

      assert.equal((await oc.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordActive])).rows[0].p, "4821");
      assert.equal((await oc.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordDone])).rows[0].p, null);
      assert.equal((await oc.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordLocked])).rows[0].p, null);
      assert.equal((await oc.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordOld])).rows[0].p, null);
    } finally {
      await oc.query("ROLLBACK").catch(() => {});
      oc.release();
    }

    // Unrelated user, assigned courier, and restaurant owner ALL get NULL (and cannot SELECT delivery_pin)
    for (const uid of [IDS.authOther, IDS.authCour, IDS.authRest]) {
      const uc = await pool.connect();
      try {
        await uc.query("BEGIN");
        await uc.query(`SET LOCAL ROLE authenticated`);
        await uc.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [uid]);
        await assertRejected(uc, "sp_x_pin", `SELECT delivery_pin FROM public.orders WHERE id = $1`, [IDS.ordActive], /^42501$/, /permission denied/i);
        assert.equal((await uc.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [IDS.ordActive])).rows[0].p, null);
      } finally {
        await uc.query("ROLLBACK").catch(() => {});
        uc.release();
      }
    }

    // service_role retains full expected access on orders
    const sc = await pool.connect();
    try {
      await sc.query("BEGIN");
      await sc.query(`SET LOCAL ROLE service_role`);
      const r = await sc.query<{ delivery_pin: string }>(`SELECT delivery_pin FROM public.orders WHERE id = $1`, [IDS.ordActive]);
      assert.equal(r.rows[0].delivery_pin, "4821");
    } finally {
      await sc.query("ROLLBACK").catch(() => {});
      sc.release();
    }
  });

  it("5. Dietary tag migration separates halal safely, sets empty defaults & stays idempotent", async () => {
    const foods = await pool.query<{ id: string; dietary_tags: string[]; allergens: string[] }>(
      `SELECT id, dietary_tags, allergens FROM public.foods ORDER BY id`
    );
    assert.deepEqual(foods.rows[0].dietary_tags, ["halal"]);
    assert.deepEqual(foods.rows[0].allergens, ["gluten"]);
    assert.deepEqual(foods.rows[1].dietary_tags, []);
    assert.deepEqual(foods.rows[1].allergens, ["dairy", "nuts"]);

    const batches = await pool.query<{ id: string; dietary_tags: string[]; allergens: string[] }>(
      `SELECT id, dietary_tags, allergens FROM public.food_batches ORDER BY id`
    );
    assert.deepEqual(batches.rows.map((b) => ({ d: b.dietary_tags, a: b.allergens })), [
      { d: ["halal"], a: [] },
      { d: ["halal"], a: ["gluten"] },
      { d: [],        a: ["gluten", "dairy"] },
      { d: ["halal"], a: ["gluten"] },
    ]);

    // Re-running 005 must NOT duplicate tags
    await runInTx(pool, MIG_005);
    const foodsAfter = await pool.query<{ dietary_tags: string[]; allergens: string[] }>(
      `SELECT dietary_tags, allergens FROM public.foods WHERE id = '88888888-8888-8888-8888-888888888801'`
    );
    assert.deepEqual(foodsAfter.rows[0].dietary_tags, ["halal"]);
    assert.deepEqual(foodsAfter.rows[0].allergens, ["gluten"]);

    // New row defaults to empty arrays (never auto-halal)
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const ins = await c.query<{ dietary_tags: string[]; allergens: string[] }>(
        `INSERT INTO public.foods (restaurant_id, name, base_price_usd, min_floor_price_usd)
         VALUES ('55555555-5555-5555-5555-555555555501', 'Unverified Item', 2.00, 1.00)
         RETURNING dietary_tags, allergens`
      );
      assert.deepEqual(ins.rows[0].dietary_tags, []);
      assert.deepEqual(ins.rows[0].allergens, []);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("6. Downstream compatibility: migration 006 applies cleanly after hardened 005 on PG 17.12", async () => {
    await runInTx(pool, MIG_006);

    const rt = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = 'public' ORDER BY tablename`
    );
    assert.deepEqual(rt.rows.map((r) => r.tablename), ["food_batches"]);

    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      const ordConf = "ff000000-0000-4000-8000-000000000299";
      await c.query(
        `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status)
         VALUES ($1, 'T005-CONF', $2, $3, 2, 2, 'QR-CONF', '7392', 'confirmed'::public.order_status)`,
        [ordConf, IDS.studOwner, IDS.restId]
      );
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authOwner]);
      assert.equal((await c.query<{ p: string | null }>(`SELECT public.get_my_order_pin($1) AS p`, [ordConf])).rows[0].p, "7392");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });
});
