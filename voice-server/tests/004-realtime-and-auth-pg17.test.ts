import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool, PoolClient } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const MIG_001 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/001_core_schema.sql"),
  "utf8"
);
const MIG_002 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/002_rls_security.sql"),
  "utf8"
);
const MIG_003 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/003_seed_pilot.sql"),
  "utf8"
);
const MIG_004 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/004_realtime_and_auth.sql"),
  "utf8"
);
const MIG_005 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/005_p0_security_hardening.sql"),
  "utf8"
);
const MIG_006 = fs.readFileSync(
  path.join(repoRoot, "supabase/migrations/006_p1_production_architecture.sql"),
  "utf8"
);

const ALL_17_OBJECTS = [
  "users",
  "students",
  "restaurants",
  "couriers",
  "foods",
  "food_batches",
  "delivery_batches",
  "orders",
  "order_items",
  "payments",
  "transactions",
  "payouts",
  "refunds",
  "complaints",
  "voice_logs",
  "audit_logs",
  "v_user_access_status",
];

const PRIVATE_14_OBJECTS = ALL_17_OBJECTS.filter(
  (t) => !["restaurants", "foods", "food_batches"].includes(t)
);

const SERVER_ONLY_AUTH_OBJECTS = [
  "orders",
  "order_items",
  "payments",
  "transactions",
  "payouts",
  "refunds",
  "delivery_batches",
  "voice_logs",
  "audit_logs",
  "v_user_access_status",
];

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

async function assertRejected42501(
  c: PoolClient,
  spName: string,
  sql: string,
  params: unknown[],
  msgPattern: RegExp
): Promise<void> {
  await c.query(`SAVEPOINT ${spName}`);
  await assert.rejects(
    () => c.query(sql, params),
    (err: unknown) => {
      const pgErr = err as { code?: string; message?: string };
      assert.equal(pgErr.code, "42501", `Expected SQLSTATE 42501, got ${pgErr.code}: ${pgErr.message}`);
      assert.match(pgErr.message ?? "", msgPattern);
      return true;
    }
  );
  await c.query(`ROLLBACK TO SAVEPOINT ${spName}`);
}

describe("004_realtime_and_auth.sql — PostgreSQL 17.12 Pre-Apply Security Audit", { skip: !DB_URL }, () => {
  let pool: Pool;

  const authUserA = "aa000000-0000-4000-8000-000000000001";
  const authUserB = "aa000000-0000-4000-8000-000000000002";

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
    `);

    await runInTx(pool, MIG_001);
    await runInTx(pool, MIG_002);
    await runInTx(pool, MIG_003);

    // Emulate exact live Supabase default ACL on public schema BEFORE 004 runs
    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);

    await runInTx(pool, MIG_004);
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static SQL audit: zero DROP/DELETE/TRUNCATE/UPDATE/SECURITY DEFINER, orders excluded from Realtime", () => {
    const sqlNoComments = MIG_004.replace(/--.*$/gm, "");
    assert.doesNotMatch(sqlNoComments, /\bDROP\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(DELETE|UPDATE|TRUNCATE)\s+/im);
    assert.doesNotMatch(sqlNoComments, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.doesNotMatch(sqlNoComments, /\bSECURITY\s+DEFINER\b/i);
    assert.doesNotMatch(sqlNoComments, /\bauth\.role\s*\(/i);
    assert.match(sqlNoComments, /supabase_realtime\s+ADD\s+TABLE\s+public\.food_batches/i);
    assert.doesNotMatch(sqlNoComments, /supabase_realtime\s+ADD\s+TABLE\s+public\.orders/i);
    assert.doesNotMatch(sqlNoComments, /CREATE\s+POLICY\s+"?orders_student_insert"?/i);
    assert.doesNotMatch(sqlNoComments, /CREATE\s+POLICY\s+"?order_items_student_insert"?/i);
  });

  it("1. Realtime security: ONLY public.food_batches published; fails closed on orders or FOR ALL TABLES", async () => {
    const pub = await pool.query<{ puballtables: boolean }>(
      `SELECT puballtables FROM pg_publication WHERE pubname = 'supabase_realtime'`
    );
    assert.equal(pub.rows.length, 1);
    assert.equal(pub.rows[0].puballtables, false);

    const tables = await pool.query<{ schemaname: string; tablename: string }>(
      `SELECT schemaname, tablename FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime'
       ORDER BY schemaname, tablename`
    );
    assert.deepEqual(tables.rows, [{ schemaname: "public", tablename: "food_batches" }]);

    // Tx A: unexpected public.orders inside publication must fail closed
    const cA = await pool.connect();
    try {
      await cA.query("BEGIN");
      await cA.query(`ALTER PUBLICATION supabase_realtime ADD TABLE public.orders`);
      await assert.rejects(() => cA.query(MIG_004), /Unsafe publication state/i);
    } finally {
      await cA.query("ROLLBACK").catch(() => {});
      cA.release();
    }

    // Tx B: FOR ALL TABLES publication must fail closed
    const cB = await pool.connect();
    try {
      await cB.query("BEGIN");
      await cB.query(`DROP PUBLICATION supabase_realtime`);
      await cB.query(`CREATE PUBLICATION supabase_realtime FOR ALL TABLES`);
      await assert.rejects(() => cB.query(MIG_004), /FOR ALL TABLES/i);
    } finally {
      await cB.query("ROLLBACK").catch(() => {});
      cB.release();
    }
  });

  it("2. Auth onboarding security: blocks self-admin, field tampering, cross-UID spoof & direct order inserts", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `INSERT INTO auth.users (id, email) VALUES ($1, 'a@auth.invalid'), ($2, 'b@auth.invalid')`,
        [authUserA, authUserB]
      );
      await c.query(`SET LOCAL ROLE authenticated`);
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [authUserA]);

      // Blocked users_self_insert abuse cases
      await assertRejected42501(
        c, "sp_admin",
        `INSERT INTO public.users (auth_user_id, email, full_name, role) VALUES ($1, 'a-adm@auth.invalid', 'Fake Admin', 'admin')`,
        [authUserA],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_inactive",
        `INSERT INTO public.users (auth_user_id, email, full_name, role, is_active) VALUES ($1, 'a-in@auth.invalid', 'In', 'student', FALSE)`,
        [authUserA],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_debt",
        `INSERT INTO public.users (auth_user_id, email, full_name, role, unpaid_debt) VALUES ($1, 'a-db@auth.invalid', 'Db', 'student', 5.00)`,
        [authUserA],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_susp",
        `INSERT INTO public.users (auth_user_id, email, full_name, role, suspended_until) VALUES ($1, 'a-sp@auth.invalid', 'Sp', 'student', NOW())`,
        [authUserA],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_trust",
        `INSERT INTO public.users (auth_user_id, email, full_name, role, trust_weight) VALUES ($1, 'a-tr@auth.invalid', 'Tr', 'student', 1.50)`,
        [authUserA],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_cross_uid",
        `INSERT INTO public.users (auth_user_id, email, full_name, role) VALUES ($1, 'a-xb@auth.invalid', 'Cross', 'student')`,
        [authUserB],
        /row-level security/i
      );

      // Valid self onboarding succeeds
      const insU = await c.query<{ id: string }>(
        `INSERT INTO public.users (auth_user_id, email, full_name, role)
         VALUES ($1, 'a-ok@auth.invalid', 'Valid Student', 'student')
         RETURNING id`,
        [authUserA]
      );
      const userAId = insU.rows[0].id;

      // Blocked students_self_insert abuse cases
      await assertRejected42501(
        c, "sp_stud_ver",
        `INSERT INTO public.students (user_id, university_name, student_id_code, verification_state)
         VALUES ($1, 'Uni', 'ONB-1', 'verified')`,
        [userAId],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_stud_lim",
        `INSERT INTO public.students (user_id, university_name, student_id_code, daily_order_limit)
         VALUES ($1, 'Uni', 'ONB-2', 99)`,
        [userAId],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_stud_pts",
        `INSERT INTO public.students (user_id, university_name, student_id_code, zero_waste_points)
         VALUES ($1, 'Uni', 'ONB-3', 500)`,
        [userAId],
        /row-level security/i
      );
      await assertRejected42501(
        c, "sp_stud_cross",
        `INSERT INTO public.students (user_id, university_name, student_id_code)
         VALUES ('22222222-2222-2222-2222-222222222201', 'Uni', 'ONB-4')`,
        [],
        /row-level security/i
      );

      // Valid pending student application succeeds
      const insS = await c.query<{ id: string }>(
        `INSERT INTO public.students (user_id, university_name, student_id_code)
         VALUES ($1, 'TSUE', 'ONB-OK-1')
         RETURNING id`,
        [userAId]
      );
      assert.ok(insS.rows[0].id);

      // Direct client INSERT into server-owned orders & order_items rejected at privilege layer
      await assertRejected42501(
        c, "sp_ord_ins",
        `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin)
         VALUES ('FORGE-1', $1, '55555555-5555-5555-5555-555555555501', 1, 1, 'QR-F', '0000')`,
        [insS.rows[0].id],
        /permission denied for table orders/i
      );
      await assertRejected42501(
        c, "sp_oi_ins",
        `INSERT INTO public.order_items (order_id, food_batch_id, quantity, unit_price_usd, line_total_usd)
         VALUES ('00000000-0000-0000-0000-000000000001', '77777777-7777-7777-7777-777777777701', 1, 1, 1)`,
        [],
        /permission denied for table order_items/i
      );
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("3. Least-privilege ACLs: TRUNCATE eliminated for anon & authenticated; anon writes return 42501", async () => {
    for (const obj of ALL_17_OBJECTS) {
      const r = await pool.query<{
        anon_ins: boolean; anon_upd: boolean; anon_del: boolean; anon_tr: boolean;
        auth_tr: boolean;
      }>(`
        SELECT
          has_table_privilege('anon',          $1, 'INSERT')   AS anon_ins,
          has_table_privilege('anon',          $1, 'UPDATE')   AS anon_upd,
          has_table_privilege('anon',          $1, 'DELETE')   AS anon_del,
          has_table_privilege('anon',          $1, 'TRUNCATE') AS anon_tr,
          has_table_privilege('authenticated', $1, 'TRUNCATE') AS auth_tr
      `, [`public.${obj}`]);
      assert.equal(r.rows[0].anon_ins, false, `anon INSERT must be revoked on ${obj}`);
      assert.equal(r.rows[0].anon_upd, false, `anon UPDATE must be revoked on ${obj}`);
      assert.equal(r.rows[0].anon_del, false, `anon DELETE must be revoked on ${obj}`);
      assert.equal(r.rows[0].anon_tr,  false, `anon TRUNCATE must be revoked on ${obj}`);
      assert.equal(r.rows[0].auth_tr,  false, `authenticated TRUNCATE must be revoked on ${obj}`);
    }

    for (const obj of PRIVATE_14_OBJECTS) {
      const r = await pool.query<{ anon_sel: boolean }>(
        `SELECT has_table_privilege('anon', $1, 'SELECT') AS anon_sel`,
        [`public.${obj}`]
      );
      assert.equal(r.rows[0].anon_sel, false, `anon SELECT must be revoked on ${obj}`);
    }

    for (const obj of SERVER_ONLY_AUTH_OBJECTS) {
      const r = await pool.query<{ ins: boolean; upd: boolean; del: boolean }>(`
        SELECT
          has_table_privilege('authenticated', $1, 'INSERT') AS ins,
          has_table_privilege('authenticated', $1, 'UPDATE') AS upd,
          has_table_privilege('authenticated', $1, 'DELETE') AS del
      `, [`public.${obj}`]);
      assert.equal(r.rows[0].ins, false, `authenticated INSERT must be revoked on ${obj}`);
      assert.equal(r.rows[0].upd, false, `authenticated UPDATE must be revoked on ${obj}`);
      assert.equal(r.rows[0].del, false, `authenticated DELETE must be revoked on ${obj}`);
    }

    // Live role check as anon
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE anon`);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.restaurants`)).rows[0].c, 3);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 4);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.foods`)).rows[0].c, 0);

      await assertRejected42501(c, "sp_u_r", `UPDATE public.restaurants SET name = 'X'`, [], /permission denied/i);
      await assertRejected42501(c, "sp_d_r", `DELETE FROM public.restaurants`, [], /permission denied/i);
      await assertRejected42501(c, "sp_t_f", `TRUNCATE TABLE public.food_batches CASCADE`, [], /permission denied/i);
      await assertRejected42501(c, "sp_u_f", `UPDATE public.food_batches SET title = 'X'`, [], /permission denied/i);
      await assertRejected42501(c, "sp_i_u", `INSERT INTO public.users (email, full_name, role) VALUES ('x@x.invalid', 'X', 'student')`, [], /permission denied/i);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("4. Idempotency (2nd & 3rd run) and fail-closed drift detection for policies", async () => {
    await runInTx(pool, MIG_004);
    await runInTx(pool, MIG_004);

    const polCount = await pool.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM pg_policies WHERE schemaname = 'public'`
    );
    assert.equal(polCount.rows[0].c, 24, "Expected 22 policies from 002 + 2 onboarding policies from 004");

    // Drifted users_self_insert must fail closed
    const c1 = await pool.connect();
    try {
      await c1.query("BEGIN");
      await c1.query(`DROP POLICY "users_self_insert" ON public.users`);
      await c1.query(`CREATE POLICY "users_self_insert" ON public.users FOR INSERT TO authenticated WITH CHECK (auth_user_id = (SELECT auth.uid()))`);
      await assert.rejects(() => c1.query(MIG_004), /Policy definition mismatch/i);
    } finally {
      await c1.query("ROLLBACK").catch(() => {});
      c1.release();
    }

    // Legacy orders_student_insert must fail closed
    const c2 = await pool.connect();
    try {
      await c2.query("BEGIN");
      await c2.query(`CREATE POLICY "orders_student_insert" ON public.orders FOR INSERT TO authenticated WITH CHECK (true)`);
      await assert.rejects(() => c2.query(MIG_004), /Unsafe legacy policy/i);
    } finally {
      await c2.query("ROLLBACK").catch(() => {});
      c2.release();
    }
  });

  it("5. Downstream compatibility: 005 & 006 apply cleanly after hardened 004 on PG 17.12", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(MIG_005);
      await c.query(MIG_006);

      const rt = await c.query<{ tablename: string }>(
        `SELECT tablename FROM pg_publication_tables
         WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
         ORDER BY tablename`
      );
      assert.deepEqual(rt.rows.map((r) => r.tablename), ["food_batches"]);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });
});
