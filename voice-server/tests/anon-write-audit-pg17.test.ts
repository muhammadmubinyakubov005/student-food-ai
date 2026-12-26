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

const PRIVATE_OBJECTS = [
  "users",
  "students",
  "couriers",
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

const LEAST_PRIVILEGE_ANON_REVOKE_SQL = `
  REVOKE ALL ON
    public.users, public.students, public.couriers, public.delivery_batches,
    public.orders, public.order_items, public.payments, public.transactions,
    public.payouts, public.refunds, public.complaints, public.voice_logs,
    public.audit_logs, public.v_user_access_status
  FROM anon;

  REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON
    public.restaurants, public.foods, public.food_batches
  FROM anon;
`;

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
  msgPattern: RegExp
): Promise<void> {
  await c.query(`SAVEPOINT ${spName}`);
  await assert.rejects(
    () => c.query(sql),
    (err: unknown) => {
      const pgErr = err as { code?: string; message?: string };
      assert.equal(pgErr.code, "42501", `Expected SQLSTATE 42501, got ${pgErr.code}: ${pgErr.message}`);
      assert.match(pgErr.message ?? "", msgPattern);
      return true;
    }
  );
  await c.query(`ROLLBACK TO SAVEPOINT ${spName}`);
}

describe("Post-003 Anon PATCH/DELETE RLS & Privilege Audit — PostgreSQL 17.12", { skip: !DB_URL }, () => {
  let pool: Pool;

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
    `);

    await runInTx(pool, MIG_001);
    await runInTx(pool, MIG_002);
    await runInTx(pool, MIG_003);

    // Emulate exact live Supabase default ACL on public schema (arwdDxtm)
    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("1. Explains post-003 HTTP 200 [] vs HTTP 401: Supabase GRANT ALL + RLS returns 0 rows for UPDATE/DELETE and 42501 for INSERT", async () => {
    // Confirm Supabase-like default privileges exist on anon
    const privs = await pool.query<{ table_name: string; privs: string[] }>(`
      SELECT table_name::text AS table_name,
             array_agg(privilege_type::text ORDER BY privilege_type::text) AS privs
      FROM information_schema.table_privileges
      WHERE table_schema = 'public'
        AND grantee = 'anon'
        AND table_name IN ('restaurants', 'food_batches', 'users')
        AND privilege_type IN ('DELETE', 'INSERT', 'SELECT', 'TRUNCATE', 'UPDATE')
      GROUP BY table_name
      ORDER BY table_name
    `);
    assert.deepEqual(privs.rows, [
      { table_name: "food_batches", privs: ["DELETE", "INSERT", "SELECT", "TRUNCATE", "UPDATE"] },
      { table_name: "restaurants", privs: ["DELETE", "INSERT", "SELECT", "TRUNCATE", "UPDATE"] },
      { table_name: "users", privs: ["DELETE", "INSERT", "SELECT", "TRUNCATE", "UPDATE"] },
    ]);

    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE anon`);

      // UPDATE/DELETE with no matching RLS policy: succeeds with 0 rows (PostgREST Prefer: return=representation -> HTTP 200 [])
      const upd = await c.query(
        `UPDATE public.restaurants SET name = 'Hijack' WHERE id = '55555555-5555-5555-5555-555555555501' RETURNING *`
      );
      assert.equal(upd.rowCount, 0);
      assert.equal(upd.rows.length, 0);

      const del = await c.query(
        `DELETE FROM public.food_batches WHERE id = '77777777-7777-7777-7777-777777777701' RETURNING *`
      );
      assert.equal(del.rowCount, 0);
      assert.equal(del.rows.length, 0);

      // INSERT with no matching RLS WITH CHECK policy: throws SQLSTATE 42501 (PostgREST -> HTTP 401)
      await assertRejected42501(
        c,
        "sp_ins_users",
        `INSERT INTO public.users (email, full_name, role) VALUES ('anon@example.invalid', 'Anon', 'student')`,
        /row-level security/i
      );
      await assertRejected42501(
        c,
        "sp_ins_rest",
        `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone)
         VALUES ('11111111-1111-1111-1111-111111111101', 'Anon Rest', 'Addr', 'Zone', '+998000009999')`,
        /row-level security/i
      );
      await assertRejected42501(
        c,
        "sp_ins_batch",
        `INSERT INTO public.food_batches (restaurant_id, title, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty)
         VALUES ('55555555-5555-5555-5555-555555555501', 'Anon Batch', NOW(), NOW() + interval '2 hours', NOW() + interval '1 hour', 5, 2, 1, 1)`,
        /row-level security/i
      );
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }

    // Confirm seeded data is 100% unmodified
    const rest = await pool.query<{ name: string }>(
      `SELECT name FROM public.restaurants WHERE id = '55555555-5555-5555-5555-555555555501'`
    );
    assert.equal(rest.rows[0].name, "Central Choyxona");
    const batches = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`);
    assert.equal(batches.rows[0].c, 4);
  });

  it("2. Defense-in-depth gap: TRUNCATE privilege on anon bypasses RLS when GRANT ALL is left intact", async () => {
    const priv = await pool.query<{ can_trunc_fb: boolean; can_trunc_rest: boolean }>(`
      SELECT
        has_table_privilege('anon', 'public.food_batches', 'TRUNCATE') AS can_trunc_fb,
        has_table_privilege('anon', 'public.restaurants',  'TRUNCATE') AS can_trunc_rest
    `);
    assert.equal(priv.rows[0].can_trunc_fb, true);
    assert.equal(priv.rows[0].can_trunc_rest, true);

    // Prove empirically inside a rolled-back tx that PostgreSQL RLS does NOT stop TRUNCATE
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE anon`);
      await c.query(`TRUNCATE TABLE public.food_batches CASCADE`);
      const after = await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`);
      assert.equal(after.rows[0].c, 0, "TRUNCATE bypassed RLS inside rolled-back tx");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }

    // Confirm rollback restored all 4 food_batches
    const restored = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`);
    assert.equal(restored.rows[0].c, 4);
  });

  it("3. Recommended least-privilege REVOKE hardening forces 42501 permission denied on ALL anon writes & private reads", async () => {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(LEAST_PRIVILEGE_ANON_REVOKE_SQL);
      await c.query(`SET LOCAL ROLE anon`);

      // Public catalog SELECT remains intact
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.restaurants`)).rows[0].c, 3);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 4);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.foods`)).rows[0].c, 0);

      // UPDATE/DELETE/INSERT/TRUNCATE ALL rejected at privilege layer (42501 permission denied -> PostgREST HTTP 401)
      await assertRejected42501(
        c, "sp_upd_rest",
        `UPDATE public.restaurants SET name = 'Hijack' WHERE id = '55555555-5555-5555-5555-555555555501'`,
        /permission denied for table restaurants/i
      );
      await assertRejected42501(
        c, "sp_del_rest",
        `DELETE FROM public.restaurants WHERE id = '55555555-5555-5555-5555-555555555501'`,
        /permission denied for table restaurants/i
      );
      await assertRejected42501(
        c, "sp_ins_rest",
        `INSERT INTO public.restaurants (owner_user_id, name, address, campus_zone, phone)
         VALUES ('11111111-1111-1111-1111-111111111101', 'Anon', 'Addr', 'Zone', '+998000009999')`,
        /permission denied for table restaurants/i
      );
      await assertRejected42501(
        c, "sp_trunc_rest",
        `TRUNCATE TABLE public.restaurants`,
        /permission denied for table restaurants/i
      );
      await assertRejected42501(
        c, "sp_upd_fb",
        `UPDATE public.food_batches SET title = 'Hijack' WHERE id = '77777777-7777-7777-7777-777777777701'`,
        /permission denied for table food_batches/i
      );
      await assertRejected42501(
        c, "sp_del_fb",
        `DELETE FROM public.food_batches WHERE id = '77777777-7777-7777-7777-777777777701'`,
        /permission denied for table food_batches/i
      );
      await assertRejected42501(
        c, "sp_ins_fb",
        `INSERT INTO public.food_batches (restaurant_id, title, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty)
         VALUES ('55555555-5555-5555-5555-555555555501', 'Anon', NOW(), NOW() + interval '2 hours', NOW() + interval '1 hour', 5, 2, 1, 1)`,
        /permission denied for table food_batches/i
      );
      await assertRejected42501(
        c, "sp_trunc_fb",
        `TRUNCATE TABLE public.food_batches`,
        /permission denied for table food_batches/i
      );
      await assertRejected42501(
        c, "sp_ins_users",
        `INSERT INTO public.users (email, full_name, role) VALUES ('anon@example.invalid', 'Anon', 'student')`,
        /permission denied for table users/i
      );

      // All 13 private tables + v_user_access_status rejected at privilege layer
      for (let i = 0; i < PRIVATE_OBJECTS.length; i++) {
        const obj = PRIVATE_OBJECTS[i];
        await assertRejected42501(
          c,
          `sp_sel_${i}`,
          `SELECT * FROM public.${obj} LIMIT 1`,
          /permission denied/i
        );
      }
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });
});
