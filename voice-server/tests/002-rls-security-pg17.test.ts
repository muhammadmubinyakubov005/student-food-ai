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

const ALL_16_TABLES = [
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
];

const ID = {
  authStudA: "11000000-0000-4000-8000-000000000001",
  authStudB: "11000000-0000-4000-8000-000000000002",
  authRestA: "11000000-0000-4000-8000-000000000003",
  authRestB: "11000000-0000-4000-8000-000000000004",
  authCourA: "11000000-0000-4000-8000-000000000005",
  authCourB: "11000000-0000-4000-8000-000000000006",
  authAdmin: "11000000-0000-4000-8000-000000000007",
  userStudA: "22000000-0000-4000-8000-000000000001",
  userStudB: "22000000-0000-4000-8000-000000000002",
  userRestA: "22000000-0000-4000-8000-000000000003",
  userRestB: "22000000-0000-4000-8000-000000000004",
  userCourA: "22000000-0000-4000-8000-000000000005",
  userCourB: "22000000-0000-4000-8000-000000000006",
  userAdmin: "22000000-0000-4000-8000-000000000007",
  studA: "33000000-0000-4000-8000-000000000001",
  studB: "33000000-0000-4000-8000-000000000002",
  studCourA: "33000000-0000-4000-8000-000000000003",
  studCourB: "33000000-0000-4000-8000-000000000004",
  restA: "44000000-0000-4000-8000-000000000001",
  restB: "44000000-0000-4000-8000-000000000002",
  restPending: "44000000-0000-4000-8000-000000000003",
  courA: "55000000-0000-4000-8000-000000000001",
  courB: "55000000-0000-4000-8000-000000000002",
  foodA: "66000000-0000-4000-8000-000000000001",
  foodB: "66000000-0000-4000-8000-000000000002",
  batchA: "77000000-0000-4000-8000-000000000001",
  batchB: "77000000-0000-4000-8000-000000000002",
  delBatchA: "88000000-0000-4000-8000-000000000001",
  delBatchB: "88000000-0000-4000-8000-000000000002",
  ordA: "99000000-0000-4000-8000-000000000001",
  ordB: "99000000-0000-4000-8000-000000000002",
};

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

function collectFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesRecursive(full));
    else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe("002_rls_security.sql — PostgreSQL 17.12 Pre-Approval Audit", { skip: !DB_URL }, () => {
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

    // Grant default Supabase-style table privileges to anon/authenticated/service_role
    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
    `);

    // Seed isolated synthetic records for IDOR/RLS matrix
    for (const [authId, userId, email, name, role] of [
      [ID.authStudA, ID.userStudA, "sa@rls.invalid", "Student A", "student"],
      [ID.authStudB, ID.userStudB, "sb@rls.invalid", "Student B", "student"],
      [ID.authRestA, ID.userRestA, "ra@rls.invalid", "Owner A", "restaurant"],
      [ID.authRestB, ID.userRestB, "rb@rls.invalid", "Owner B", "restaurant"],
      [ID.authCourA, ID.userCourA, "ca@rls.invalid", "Courier A", "courier"],
      [ID.authCourB, ID.userCourB, "cb@rls.invalid", "Courier B", "courier"],
      [ID.authAdmin, ID.userAdmin, "ad@rls.invalid", "Admin RLS", "admin"],
    ] as const) {
      await pool.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [authId, email]);
      await pool.query(
        `INSERT INTO public.users (id, auth_user_id, email, full_name, role)
         VALUES ($1, $2, $3, $4, $5::public.user_role)`,
        [userId, authId, email, name, role]
      );
    }

    await pool.query(`
      INSERT INTO public.students (id, user_id, university_name, student_id_code, verification_state) VALUES
        ('${ID.studA}', '${ID.userStudA}', 'TSUE', 'RLS-SA-1', 'verified'),
        ('${ID.studB}', '${ID.userStudB}', 'TSUE', 'RLS-SB-1', 'verified'),
        ('${ID.studCourA}', '${ID.userCourA}', 'TSUE', 'RLS-CA-1', 'verified'),
        ('${ID.studCourB}', '${ID.userCourB}', 'TSUE', 'RLS-CB-1', 'verified');
      INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state) VALUES
        ('${ID.restA}', '${ID.userRestA}', 'Rest A', 'Addr A', 'Zone A', '+998900001001', 'verified'),
        ('${ID.restB}', '${ID.userRestB}', 'Rest B', 'Addr B', 'Zone B', '+998900001002', 'verified'),
        ('${ID.restPending}', '${ID.userRestB}', 'Rest Pending', 'Addr P', 'Zone P', '+998900001003', 'pending');
      INSERT INTO public.couriers (id, user_id, student_id, is_online) VALUES
        ('${ID.courA}', '${ID.userCourA}', '${ID.studCourA}', TRUE),
        ('${ID.courB}', '${ID.userCourB}', '${ID.studCourB}', TRUE);
      INSERT INTO public.foods (id, restaurant_id, name, base_price_usd, min_floor_price_usd) VALUES
        ('${ID.foodA}', '${ID.restA}', 'Food A', 4.00, 1.50),
        ('${ID.foodB}', '${ID.restB}', 'Food B', 4.00, 1.50);
      INSERT INTO public.food_batches (id, restaurant_id, food_id, title, cooked_at, expires_at, pickup_window_end, original_price_usd, min_price_usd, initial_qty, remaining_qty, status) VALUES
        ('${ID.batchA}', '${ID.restA}', '${ID.foodA}', 'Batch A', NOW() - INTERVAL '30 min', NOW() + INTERVAL '2 hours', NOW() + INTERVAL '1 hour', 4.00, 1.50, 5, 5, 'active'),
        ('${ID.batchB}', '${ID.restB}', '${ID.foodB}', 'Batch B', NOW() - INTERVAL '30 min', NOW() + INTERVAL '2 hours', NOW() + INTERVAL '1 hour', 4.00, 1.50, 5, 5, 'active');
      INSERT INTO public.delivery_batches (id, restaurant_id, courier_id, target_dorm) VALUES
        ('${ID.delBatchA}', '${ID.restA}', '${ID.courA}', 'Dorm 1'),
        ('${ID.delBatchB}', '${ID.restB}', '${ID.courB}', 'Dorm 2');
      INSERT INTO public.orders (id, order_code, student_id, restaurant_id, delivery_batch_id, courier_id, fulfillment_mode, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin, status) VALUES
        ('${ID.ordA}', 'RLS-ORD-A', '${ID.studA}', '${ID.restA}', '${ID.delBatchA}', '${ID.courA}', 'student_delivery', 3.00, 3.45, 'QR-RLS-A', '1111', 'picked_up'),
        ('${ID.ordB}', 'RLS-ORD-B', '${ID.studB}', '${ID.restB}', '${ID.delBatchB}', '${ID.courB}', 'student_delivery', 3.00, 3.45, 'QR-RLS-B', '2222', 'picked_up');
      INSERT INTO public.order_items (order_id, food_batch_id, quantity, unit_price_usd, line_total_usd) VALUES
        ('${ID.ordA}', '${ID.batchA}', 1, 3.00, 3.00),
        ('${ID.ordB}', '${ID.batchB}', 1, 3.00, 3.00);
      INSERT INTO public.payments (order_id, amount_usd) VALUES
        ('${ID.ordA}', 3.45),
        ('${ID.ordB}', 3.45);
      INSERT INTO public.refunds (order_id, amount_usd, reason) VALUES
        ('${ID.ordA}', 1.00, 'Test A'),
        ('${ID.ordB}', 1.00, 'Test B');
      INSERT INTO public.transactions (user_id, order_id, tx_type, amount_usd, direction) VALUES
        ('${ID.userStudA}', '${ID.ordA}', 'hold', 3.45, 'debit'),
        ('${ID.userStudB}', '${ID.ordB}', 'hold', 3.45, 'debit');
      INSERT INTO public.payouts (recipient_type, restaurant_id, courier_id, period_start, period_end, gross_amount_usd, net_amount_usd, scheduled_for) VALUES
        ('restaurant', '${ID.restA}', NULL, CURRENT_DATE, CURRENT_DATE, 10.00, 9.00, NOW() + INTERVAL '2 days'),
        ('restaurant', '${ID.restB}', NULL, CURRENT_DATE, CURRENT_DATE, 10.00, 9.00, NOW() + INTERVAL '2 days'),
        ('courier', NULL, '${ID.courA}', CURRENT_DATE, CURRENT_DATE, 5.00, 5.00, NOW() + INTERVAL '2 days'),
        ('courier', NULL, '${ID.courB}', CURRENT_DATE, CURRENT_DATE, 5.00, 5.00, NOW() + INTERVAL '2 days');
      INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description) VALUES
        ('${ID.ordA}', '${ID.userStudA}', 'restaurant', 'quality', 'Comp A'),
        ('${ID.ordB}', '${ID.userStudB}', 'restaurant', 'quality', 'Comp B');
      INSERT INTO public.voice_logs (user_id, role, outcome) VALUES
        ('${ID.userStudA}', 'student', 'VL A'),
        ('${ID.userStudB}', 'student', 'VL B');
      INSERT INTO public.audit_logs (actor_user_id, entity_type, entity_id, action) VALUES
        ('${ID.userStudA}', 'order', '${ID.ordA}', 'ACT A'),
        ('${ID.userStudB}', 'order', '${ID.ordB}', 'ACT B');
    `);
  });

  after(async () => {
    if (pool) await pool.end();
  });

  it("0. Static SQL audit & frontend service-role leak check", () => {
    const sqlNoComments = MIG_002.replace(/--.*$/gm, "");
    assert.doesNotMatch(sqlNoComments, /\bDROP\s+POLICY\b/i);
    assert.doesNotMatch(sqlNoComments, /\bDROP\s+TABLE\b/i);
    assert.doesNotMatch(sqlNoComments, /\bTRUNCATE\b/i);
    assert.doesNotMatch(sqlNoComments, /^\s*(DELETE|UPDATE)\s+/im);
    assert.doesNotMatch(sqlNoComments, /\bauth\.role\s*\(/i);
    assert.match(sqlNoComments, /\bFROM\s+pg_policies\b/i);
    const enableMatches = sqlNoComments.match(/ENABLE ROW LEVEL SECURITY/gi) ?? [];
    assert.equal(enableMatches.length, 16);

    const webFiles = collectFilesRecursive(path.join(repoRoot, "web/src"));
    for (const f of webFiles) {
      const content = fs.readFileSync(f, "utf8");
      assert.doesNotMatch(content, /SERVICE_ROLE/i, `Service role reference found in client file: ${f}`);
    }
  });

  it("1. All 16 tables RLS enabled, 22 policies created, 2nd run idempotent & mismatch fails closed", async () => {
    const rls = await pool.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    assert.equal(rls.rows.length, 16);
    for (const row of rls.rows) {
      assert.equal(row.rowsecurity, true, `RLS must be enabled on public.${row.tablename}`);
    }

    const polCount = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM pg_policies WHERE schemaname = 'public'`
    );
    assert.equal(polCount.rows[0].cnt, 22);

    // 2nd run succeeds idempotently
    await runInTx(pool, MIG_002);

    // Misconfigured policy fails closed and is NOT auto-altered
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`DROP POLICY "users_self_select" ON public.users`);
      await c.query(`CREATE POLICY "users_self_select" ON public.users FOR SELECT TO public USING (true)`);
      await assert.rejects(() => c.query(MIG_002), /Policy definition mismatch/i);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  });

  it("2. Anon role sees ONLY public catalog (pending restaurant & all 13 private tables hidden)", async () => {
    await withRole("anon", null, async (c) => {
      const rests = await c.query<{ id: string }>(`SELECT id FROM public.restaurants ORDER BY id`);
      assert.deepEqual(rests.rows.map((r) => r.id), [ID.restA, ID.restB]); // pending hidden!

      const foods = await c.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.foods`);
      assert.equal(foods.rows[0].cnt, 2);

      const batches = await c.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.food_batches`);
      assert.equal(batches.rows[0].cnt, 2);

      for (const tbl of [
        "users", "students", "couriers", "delivery_batches", "orders",
        "order_items", "payments", "transactions", "payouts", "refunds",
        "complaints", "voice_logs", "audit_logs",
      ]) {
        const res = await c.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.${tbl}`);
        assert.equal(res.rows[0].cnt, 0, `anon must see 0 rows in public.${tbl}`);
      }
    });
  });

  it("3. IDOR & cross-user isolation across Student, Restaurant, Courier & Admin JWT", async () => {
    // Student A vs Student B
    await withRole("authenticated", ID.authStudA, async (c) => {
      const u = await c.query<{ id: string }>(`SELECT id FROM public.users`);
      assert.deepEqual(u.rows.map((r) => r.id), [ID.userStudA]);
      const o = await c.query<{ id: string }>(`SELECT id FROM public.orders`);
      assert.deepEqual(o.rows.map((r) => r.id), [ID.ordA]);
      const updB = await c.query(`UPDATE public.users SET full_name = 'Hacked' WHERE id = $1`, [ID.userStudB]);
      assert.equal(updB.rowCount, 0);
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description)
             VALUES ($1, $2, 'restaurant', 'fake', 'Spoofed reporter')`,
            [ID.ordB, ID.userStudB]
          ),
        /row-level security/i
      );
    });

    // Restaurant A vs Restaurant B
    await withRole("authenticated", ID.authRestA, async (c) => {
      const o = await c.query<{ id: string }>(`SELECT id FROM public.orders`);
      assert.deepEqual(o.rows.map((r) => r.id), [ID.ordA]);
      const ownUpd = await c.query(`UPDATE public.food_batches SET title = 'Batch A Updated' WHERE id = $1`, [ID.batchA]);
      assert.equal(ownUpd.rowCount, 1);
      const crossUpd = await c.query(`UPDATE public.food_batches SET title = 'Hijacked' WHERE id = $1`, [ID.batchB]);
      assert.equal(crossUpd.rowCount, 0);
      const crossRest = await c.query(`UPDATE public.restaurants SET name = 'Hijacked' WHERE id = $1`, [ID.restB]);
      assert.equal(crossRest.rowCount, 0);
      const p = await c.query<{ restaurant_id: string }>(`SELECT restaurant_id FROM public.payouts`);
      assert.deepEqual(p.rows.map((r) => r.restaurant_id), [ID.restA]);
    });

    // Courier A vs Courier B
    await withRole("authenticated", ID.authCourA, async (c) => {
      const o = await c.query<{ id: string }>(`SELECT id FROM public.orders`);
      assert.deepEqual(o.rows.map((r) => r.id), [ID.ordA]);
      const crossCour = await c.query(`UPDATE public.couriers SET is_online = FALSE WHERE id = $1`, [ID.courB]);
      assert.equal(crossCour.rowCount, 0);
      const p = await c.query<{ courier_id: string }>(`SELECT courier_id FROM public.payouts`);
      assert.deepEqual(p.rows.map((r) => r.courier_id), [ID.courA]);
    });

    // Admin using direct authenticated JWT (NOT service_role) stays RLS-scoped
    await withRole("authenticated", ID.authAdmin, async (c) => {
      const u = await c.query<{ id: string }>(`SELECT id FROM public.users`);
      assert.deepEqual(u.rows.map((r) => r.id), [ID.userAdmin]);
      const o = await c.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.orders`);
      assert.equal(o.rows[0].cnt, 0);
    });
  });

  it("4. Zero RLS recursion across all 16 tables for Student, Restaurant & Courier", async () => {
    for (const authUid of [ID.authStudA, ID.authRestA, ID.authCourA]) {
      await withRole("authenticated", authUid, async (c) => {
        for (const tbl of ALL_16_TABLES) {
          await c.query(`SELECT COUNT(*)::int FROM public.${tbl}`);
        }
      });
    }
  });

  it("5. Privilege escalation audit: blocks forged INSERTs & documents exact 002-only boundary before 005/006", async () => {
    // 002 alone blocks unauthorized INSERTs into sensitive tables
    await withRole("authenticated", ID.authStudA, async (c) => {
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin)
             VALUES ('BYP-1', $1, $2, 1, 1, 'QR-BYP', '0000')`,
            [ID.studA, ID.restA]
          ),
        /row-level security/i
      );
    });
    await withRole("authenticated", ID.authStudA, async (c) => {
      await assert.rejects(
        () => c.query(`INSERT INTO public.audit_logs (entity_type, entity_id, action) VALUES ('x', 'y', 'FAKE')`),
        /row-level security/i
      );
    });

    // Documented 002-only pre-hardening boundary (closed later by 005 & 006!)
    await withRole("authenticated", ID.authStudA, async (c) => {
      const r = await c.query(`UPDATE public.users SET role = 'admin' WHERE id = $1`, [ID.userStudA]);
      assert.equal(r.rowCount, 1, "CONFIRMED RISK in 002 alone: users.role trigger requires 005!");
    });
    await withRole("authenticated", ID.authCourA, async (c) => {
      const pin = await c.query<{ delivery_pin: string }>(
        `SELECT delivery_pin FROM public.orders WHERE id = $1`,
        [ID.ordA]
      );
      assert.equal(pin.rows[0].delivery_pin, "1111", "CONFIRMED RISK in 002 alone: delivery_pin column revoke requires 005!");
    });
  });

  it("6. Service-role bypass safety: only service_role has BYPASSRLS (anon/authenticated do not)", async () => {
    const roles = await pool.query<{ rolname: string; rolbypassrls: boolean }>(
      `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') ORDER BY rolname`
    );
    const map = new Map(roles.rows.map((r) => [r.rolname, r.rolbypassrls]));
    assert.equal(map.get("anon"), false);
    assert.equal(map.get("authenticated"), false);
    assert.equal(map.get("service_role"), true);

    await withRole("service_role", null, async (c) => {
      const orders = await c.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.orders`);
      assert.equal(orders.rows[0].cnt, 2);
    });
  });
});
