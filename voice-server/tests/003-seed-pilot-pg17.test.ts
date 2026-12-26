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

const SEED_USER_IDS = [
  "11111111-1111-1111-1111-111111111101",
  "11111111-1111-1111-1111-111111111102",
  "11111111-1111-1111-1111-111111111103",
  "22222222-2222-2222-2222-222222222201",
  "22222222-2222-2222-2222-222222222202",
];
const SEED_STUDENT_IDS = [
  "44444444-4444-4444-4444-444444444401",
  "44444444-4444-4444-4444-444444444402",
];
const SEED_RESTAURANT_IDS = [
  "55555555-5555-5555-5555-555555555501",
  "55555555-5555-5555-5555-555555555502",
  "55555555-5555-5555-5555-555555555503",
];
const SEED_COURIER_IDS = ["66666666-6666-6666-6666-666666666601"];
const SEED_BATCH_IDS = [
  "77777777-7777-7777-7777-777777777701",
  "77777777-7777-7777-7777-777777777702",
  "77777777-7777-7777-7777-777777777703",
  "77777777-7777-7777-7777-777777777704",
];

const OTHER_11_TABLES = [
  "foods",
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

async function deleteSeedRows(c: PoolClient): Promise<void> {
  await c.query(`DELETE FROM public.food_batches WHERE id = ANY($1::uuid[])`, [SEED_BATCH_IDS]);
  await c.query(`DELETE FROM public.couriers     WHERE id = ANY($1::uuid[])`, [SEED_COURIER_IDS]);
  await c.query(`DELETE FROM public.restaurants  WHERE id = ANY($1::uuid[])`, [SEED_RESTAURANT_IDS]);
  await c.query(`DELETE FROM public.students     WHERE id = ANY($1::uuid[])`, [SEED_STUDENT_IDS]);
  await c.query(
    `DELETE FROM public.users WHERE id = ANY($1::uuid[]) AND email LIKE '%@seed.studentfood.invalid'`,
    [SEED_USER_IDS]
  );
}

describe("003_seed_pilot.sql — PostgreSQL 17.12 Pre-Apply Audit", { skip: !DB_URL }, () => {
  let pool: Pool;

  async function withRole(
    role: "anon" | "authenticated" | "service_role",
    authUid: string | null,
    fn: (c: PoolClient) => Promise<void>
  ) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SET LOCAL ROLE ${role}`);
      if (authUid) {
        await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [authUid]);
      }
      await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  }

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

    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static SQL audit: INSERT-only, no admin, RFC 2606 emails, non-routable phones, full ON CONFLICT", () => {
    const sqlNoComments = MIG_003.replace(/--.*$/gm, "");
    const insertMatches = sqlNoComments.match(/\bINSERT\s+INTO\b/gi) ?? [];
    assert.equal(insertMatches.length, 5, "Expected exactly 5 INSERT statements");

    assert.doesNotMatch(sqlNoComments, /\bUPDATE\b/i);
    assert.doesNotMatch(sqlNoComments, /\bDELETE\b/i);
    assert.doesNotMatch(sqlNoComments, /\bTRUNCATE\b/i);
    assert.doesNotMatch(sqlNoComments, /\bDROP\b/i);
    assert.doesNotMatch(sqlNoComments, /\bALTER\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.doesNotMatch(sqlNoComments, /,\s*'admin'\s*,/i);
    assert.doesNotMatch(sqlNoComments, /'admin'/i);

    // Every email literal must end with @seed.studentfood.invalid
    const emailLiterals = sqlNoComments.match(/'[^']*@[^']*'/g) ?? [];
    assert.ok(emailLiterals.length > 0, "Expected synthetic email literals");
    for (const lit of emailLiterals) {
      assert.match(lit, /^'[^']+@seed\.studentfood\.invalid'$/, `Non-synthetic email found: ${lit}`);
    }

    // No real Uzbekistan mobile numbers (+99890..+99899)
    assert.doesNotMatch(sqlNoComments, /\+9989\d/);

    // Must use full-constraint ON CONFLICT DO NOTHING (no narrow target columns)
    const onConflictAll = sqlNoComments.match(/\bON\s+CONFLICT\b/gi) ?? [];
    const onConflictDoNothing = sqlNoComments.match(/\bON\s+CONFLICT\s+DO\s+NOTHING\b/gi) ?? [];
    assert.equal(onConflictAll.length, 5);
    assert.equal(onConflictDoNothing.length, 5);
    assert.doesNotMatch(sqlNoComments, /\bON\s+CONFLICT\s*\(/i);
  });

  it("1. Forward compatibility with 001 + 002 on PG 17: exact counts, synthetic data & batch integrity", async () => {
    const counts = {
      users: (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.users`)).rows[0].c,
      students: (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.students`)).rows[0].c,
      restaurants: (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.restaurants`)).rows[0].c,
      couriers: (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.couriers`)).rows[0].c,
      food_batches: (await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c,
    };
    assert.deepEqual(counts, {
      users: 5,
      students: 2,
      restaurants: 3,
      couriers: 1,
      food_batches: 4,
    });

    const admins = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.users WHERE role = 'admin'`);
    assert.equal(admins.rows[0].c, 0);

    const linkedAuth = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.users WHERE auth_user_id IS NOT NULL`);
    assert.equal(linkedAuth.rows[0].c, 0);

    for (const tbl of OTHER_11_TABLES) {
      const r = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.${tbl}`);
      assert.equal(r.rows[0].c, 0, `Expected 0 rows in public.${tbl}`);
    }

    const users = await pool.query<{ email: string; phone: string }>(`SELECT email, phone FROM public.users`);
    for (const u of users.rows) {
      assert.match(u.email, /@seed\.studentfood\.invalid$/);
      assert.match(u.phone, /^\+99800000/);
    }

    const rests = await pool.query<{ phone: string }>(`SELECT phone FROM public.restaurants`);
    for (const r of rests.rows) {
      assert.match(r.phone, /^\+99800000/);
    }

    const batches = await pool.query<{ ok: boolean }>(`
      SELECT bool_and(
        expires_at > cooked_at
        AND remaining_qty <= initial_qty
        AND min_price_usd <= original_price_usd
      ) AS ok
      FROM public.food_batches
    `);
    assert.equal(batches.rows[0].ok, true);
  });

  it("2. Idempotency (2nd & 3rd run) and partial-conflict resilience (no 23505 / 23503)", async () => {
    await runInTx(pool, MIG_003);
    await runInTx(pool, MIG_003);

    for (const [tbl, expected] of [
      ["users", 5],
      ["students", 2],
      ["restaurants", 3],
      ["couriers", 1],
      ["food_batches", 4],
    ] as const) {
      const r = await pool.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.${tbl}`);
      assert.equal(r.rows[0].c, expected, `Duplicate rows detected in public.${tbl}`);
    }

    // Partial-conflict test inside a rolled-back transaction:
    // pre-existing user collides on phone (+998000001001) and another on email (malika.demo@...)
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await deleteSeedRows(c);

      await c.query(
        `INSERT INTO public.users (id, email, phone, full_name, role)
         VALUES
           ('99999999-0000-4000-8000-000000000001', 'existing-phone@example.invalid', '+998000001001', 'Existing Phone User', 'student'),
           ('99999999-0000-4000-8000-000000000002', 'malika.demo@seed.studentfood.invalid', '+998000009999', 'Existing Email User', 'student')`
      );

      // Must NOT throw 23505 (unique violation) or 23503 (FK violation)
      await c.query(MIG_003);

      // Pre-existing users remain untouched
      const existing = await c.query<{ full_name: string }>(
        `SELECT full_name FROM public.users
         WHERE id IN ('99999999-0000-4000-8000-000000000001', '99999999-0000-4000-8000-000000000002')
         ORDER BY id`
      );
      assert.deepEqual(
        existing.rows.map((r) => r.full_name),
        ["Existing Phone User", "Existing Email User"]
      );

      // Conflicting restaurant owners skipped -> only 3rd restaurant (bobur) and its 1 batch inserted
      const seededRests = await c.query<{ id: string }>(`SELECT id FROM public.restaurants ORDER BY id`);
      assert.deepEqual(seededRests.rows.map((r) => r.id), ["55555555-5555-5555-5555-555555555503"]);
      const seededBatches = await c.query<{ id: string }>(`SELECT id FROM public.food_batches ORDER BY id`);
      assert.deepEqual(seededBatches.rows.map((r) => r.id), ["77777777-7777-7777-7777-777777777704"]);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("3. RLS interaction with 002: anon catalog-only, unrelated auth user cannot hijack auth_user_id IS NULL rows", async () => {
    // anon
    await withRole("anon", null, async (c) => {
      const rests = await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.restaurants`);
      assert.equal(rests.rows[0].c, 3);
      const batches = await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`);
      assert.equal(batches.rows[0].c, 4);

      for (const tbl of ["users", "students", "couriers", ...OTHER_11_TABLES]) {
        const r = await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.${tbl}`);
        assert.equal(r.rows[0].c, 0, `anon leaked rows from public.${tbl}`);
      }

      const updRest = await c.query(`UPDATE public.restaurants SET name = 'Anon Hijack'`);
      assert.equal(updRest.rowCount, 0);
      const delBatch = await c.query(`DELETE FROM public.food_batches`);
      assert.equal(delBatch.rowCount, 0);
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.users (email, full_name, role) VALUES ('anon@example.invalid', 'Anon', 'student')`
          ),
        /row-level security/i
      );
    });

    // Unrelated authenticated user attempting to read/hijack seeded rows where auth_user_id IS NULL
    const setupC = await pool.connect();
    try {
      await setupC.query("BEGIN");
      const extAuth = "aaaaaaaa-0000-4000-8000-000000000001";
      await setupC.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'ext@example.invalid')`, [extAuth]);
      await setupC.query(
        `INSERT INTO public.users (id, auth_user_id, email, full_name, role)
         VALUES ('bbbbbbbb-0000-4000-8000-000000000001', $1, 'ext@example.invalid', 'External User', 'student')`,
        [extAuth]
      );
      await setupC.query(`SET LOCAL ROLE authenticated`);
      await setupC.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [extAuth]);

      const users = await setupC.query<{ id: string }>(`SELECT id FROM public.users`);
      assert.deepEqual(users.rows.map((r) => r.id), ["bbbbbbbb-0000-4000-8000-000000000001"]);
      const studs = await setupC.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.students`);
      assert.equal(studs.rows[0].c, 0);
      const cours = await setupC.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.couriers`);
      assert.equal(cours.rows[0].c, 0);

      const updRests = await setupC.query(`UPDATE public.restaurants SET name = 'Hijacked'`);
      assert.equal(updRests.rowCount, 0);
      const delRests = await setupC.query(`DELETE FROM public.restaurants`);
      assert.equal(delRests.rowCount, 0);
      const updBatches = await setupC.query(`UPDATE public.food_batches SET title = 'Hijacked'`);
      assert.equal(updBatches.rowCount, 0);
      const delBatches = await setupC.query(`DELETE FROM public.food_batches`);
      assert.equal(delBatches.rowCount, 0);
    } finally {
      await setupC.query("ROLLBACK").catch(() => {});
      setupC.release();
    }

    // service_role sees all seeded rows
    await withRole("service_role", null, async (c) => {
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.users`)).rows[0].c, 5);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.students`)).rows[0].c, 2);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.restaurants`)).rows[0].c, 3);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.couriers`)).rows[0].c, 1);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 4);
    });
  });

  it("4. Rollback & data integrity: reverse-FK cleanup preserves real rows; ON DELETE RESTRICT blocks referenced deletes", async () => {
    // Part A: Reverse-FK cleanup removes ONLY 003 seed rows and leaves non-seed records intact
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `INSERT INTO public.users (id, email, phone, full_name, role)
         VALUES ('cccccccc-0000-4000-8000-000000000001', 'real-user@example.invalid', '+998777000111', 'Real User', 'student')`
      );
      await c.query(
        `INSERT INTO public.students (id, user_id, university_name, student_id_code, verification_state)
         VALUES ('cccccccc-0000-4000-8000-000000000002', 'cccccccc-0000-4000-8000-000000000001', 'Real Uni', 'REAL-001', 'verified')`
      );
      await c.query(
        `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone)
         VALUES ('cccccccc-0000-4000-8000-000000000003', 'cccccccc-0000-4000-8000-000000000001', 'Real Rest', 'Real Addr', 'Zone R', '+998777000112')`
      );

      await deleteSeedRows(c);

      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 0);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.couriers`)).rows[0].c, 0);
      assert.deepEqual(
        (await c.query<{ id: string }>(`SELECT id FROM public.users`)).rows.map((r) => r.id),
        ["cccccccc-0000-4000-8000-000000000001"]
      );
      assert.deepEqual(
        (await c.query<{ id: string }>(`SELECT id FROM public.students`)).rows.map((r) => r.id),
        ["cccccccc-0000-4000-8000-000000000002"]
      );
      assert.deepEqual(
        (await c.query<{ id: string }>(`SELECT id FROM public.restaurants`)).rows.map((r) => r.id),
        ["cccccccc-0000-4000-8000-000000000003"]
      );

      // Re-seed 003 cleanly after cleanup
      await c.query(MIG_003);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.users`)).rows[0].c, 6);
      assert.equal((await c.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM public.food_batches`)).rows[0].c, 4);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }

    // Part B: Referenced seed rows are protected by ON DELETE RESTRICT
    const c2 = await pool.connect();
    try {
      await c2.query("BEGIN");
      const ordId = "dddddddd-0000-4000-8000-000000000001";
      await c2.query(
        `INSERT INTO public.orders (id, order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin)
         VALUES ($1, 'SEED-REF-1', '44444444-4444-4444-4444-444444444401', '55555555-5555-5555-5555-555555555501', 2.00, 2.00, 'QR-SEED-REF', '1234')`,
        [ordId]
      );
      await c2.query(
        `INSERT INTO public.order_items (order_id, food_batch_id, quantity, unit_price_usd, line_total_usd)
         VALUES ($1, '77777777-7777-7777-7777-777777777701', 1, 2.00, 2.00)`,
        [ordId]
      );

      await c2.query("SAVEPOINT sp_fb");
      await assert.rejects(
        () => c2.query(`DELETE FROM public.food_batches WHERE id = '77777777-7777-7777-7777-777777777701'`),
        /foreign key constraint/i
      );
      await c2.query("ROLLBACK TO SAVEPOINT sp_fb");

      await c2.query("SAVEPOINT sp_rest");
      await assert.rejects(
        () => c2.query(`DELETE FROM public.restaurants WHERE id = '55555555-5555-5555-5555-555555555501'`),
        /foreign key constraint/i
      );
      await c2.query("ROLLBACK TO SAVEPOINT sp_rest");

      await c2.query("SAVEPOINT sp_stud");
      await assert.rejects(
        () => c2.query(`DELETE FROM public.students WHERE id = '44444444-4444-4444-4444-444444444401'`),
        /foreign key constraint/i
      );
      await c2.query("ROLLBACK TO SAVEPOINT sp_stud");
    } finally {
      await c2.query("ROLLBACK").catch(() => {});
      c2.release();
    }
  });
});
