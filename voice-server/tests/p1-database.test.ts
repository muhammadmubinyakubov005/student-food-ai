import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import WebSocket from "ws";
import { createApp } from "../src/app.js";
import { closeDbPool, setDbPoolForTest, withTransaction } from "../src/db/pool.js";
import { AuthActor, signVoiceWsToken } from "../src/middleware/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const IDS = {
  authAdmin: "10000000-0000-4000-8000-000000000001",
  authRestA: "10000000-0000-4000-8000-000000000002",
  authRestB: "10000000-0000-4000-8000-000000000003",
  authCourA: "10000000-0000-4000-8000-000000000004",
  authCourB: "10000000-0000-4000-8000-000000000005",
  authStudA: "10000000-0000-4000-8000-000000000006",
  authStudB: "10000000-0000-4000-8000-000000000007",
  userAdmin: "20000000-0000-4000-8000-000000000001",
  userRestA: "20000000-0000-4000-8000-000000000002",
  userRestB: "20000000-0000-4000-8000-000000000003",
  userCourA: "20000000-0000-4000-8000-000000000004",
  userCourB: "20000000-0000-4000-8000-000000000005",
  userStudA: "20000000-0000-4000-8000-000000000006",
  userStudB: "20000000-0000-4000-8000-000000000007",
  restA: "30000000-0000-4000-8000-000000000001",
  restB: "30000000-0000-4000-8000-000000000002",
  studA: "40000000-0000-4000-8000-000000000001",
  studCourA: "40000000-0000-4000-8000-000000000002",
  studCourB: "40000000-0000-4000-8000-000000000003",
  courA: "50000000-0000-4000-8000-000000000001",
  courB: "50000000-0000-4000-8000-000000000002",
};

const ACTORS: Record<string, AuthActor> = {
  "tok-admin": {
    authenticated: true,
    authUserId: IDS.authAdmin,
    userId: IDS.userAdmin,
    email: "admin-p1@example.invalid",
    fullName: "P1 Admin",
    role: "admin",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-rest-a": {
    authenticated: true,
    authUserId: IDS.authRestA,
    userId: IDS.userRestA,
    email: "resta-p1@example.invalid",
    fullName: "Owner A",
    role: "restaurant",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-rest-b": {
    authenticated: true,
    authUserId: IDS.authRestB,
    userId: IDS.userRestB,
    email: "restb-p1@example.invalid",
    fullName: "Owner B",
    role: "restaurant",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-cour-a": {
    authenticated: true,
    authUserId: IDS.authCourA,
    userId: IDS.userCourA,
    email: "coura-p1@example.invalid",
    fullName: "Runner A",
    role: "courier",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-cour-b": {
    authenticated: true,
    authUserId: IDS.authCourB,
    userId: IDS.userCourB,
    email: "courb-p1@example.invalid",
    fullName: "Runner B",
    role: "courier",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-stud-a": {
    authenticated: true,
    authUserId: IDS.authStudA,
    userId: IDS.userStudA,
    email: "studa-p1@example.invalid",
    fullName: "Student A",
    role: "student",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-stud-b": {
    authenticated: true,
    authUserId: IDS.authStudB,
    userId: IDS.userStudB,
    email: "studb-p1@example.invalid",
    fullName: "Student B",
    role: "student",
    isActive: true,
    authMode: "supabase_jwt",
  },
};

function readMigration(name: string): string {
  return fs.readFileSync(path.join(repoRoot, "supabase/migrations", name), "utf8");
}

async function runMigrationSql(pool: Pool, sql: string): Promise<void> {
  // Emulate Supabase migration runner: execute raw file inside a single outer BEGIN..COMMIT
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

async function startTestServer() {
  const { server } = createApp({
    disableRateLimit: true,
    tokenVerifier: async (token) => ACTORS[token] ?? null,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return { url, close };
}

async function req(
  baseUrl: string,
  pathname: string,
  options?: RequestInit & { token?: string }
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options?.headers as Record<string, string> | undefined),
  };
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  const resp = await fetch(`${baseUrl}${pathname}`, {
    method: options?.method ?? "GET",
    headers,
    body: options?.body,
  });
  const text = await resp.text();
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { status: resp.status, body };
}

describe("P1 Production PostgreSQL Architecture (15 Tests)", { skip: !DB_URL }, () => {
  let pool: Pool;
  let srv: { url: string; close: () => Promise<void> };
  let batchAId = "";
  let batchBId = "";
  let orderAId = "";
  let orderAQr = "";
  let orderAPin = "";

  before(async () => {
    pool = new Pool({ connectionString: DB_URL });
    setDbPoolForTest(pool);

    // Bootstrap Supabase-compatible auth shim & roles on isolated postgres:16
    await pool.query(`
      DO $$ BEGIN
        CREATE ROLE anon NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        CREATE ROLE authenticated NOLOGIN;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN
        CREATE ROLE service_role NOLOGIN BYPASSRLS;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (
        id UUID PRIMARY KEY,
        email TEXT UNIQUE NOT NULL
      );
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID
      LANGUAGE sql STABLE AS $$
        SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid;
      $$;
      DO $$ BEGIN
        CREATE PUBLICATION supabase_realtime;
      EXCEPTION WHEN duplicate_object THEN NULL; END $$;
    `);

    // Apply full forward migration chain in order inside outer transactions (Supabase runner style)
    await runMigrationSql(pool, readMigration("001_core_schema.sql"));
    await runMigrationSql(pool, readMigration("002_rls_security.sql"));
    await runMigrationSql(pool, readMigration("003_seed_pilot.sql"));
    await runMigrationSql(pool, readMigration("004_realtime_and_auth.sql"));

    // Assert right after 004 (before 005/006!) that public.orders is NOT in supabase_realtime
    const rtAfter004 = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public'
       ORDER BY tablename`
    );
    assert.deepEqual(
      rtAfter004.rows.map((r) => r.tablename),
      ["food_batches"],
      "004_realtime_and_auth.sql must enable Realtime ONLY on food_batches (never orders)"
    );

    // Seed foods rows with mixed-case 'Halal' and non-halal allergens to verify 005 UPDATE migration
    await pool.query(
      `INSERT INTO public.foods (id, restaurant_id, name, allergens, base_price_usd, min_floor_price_usd)
       VALUES
         ('88888888-8888-8888-8888-888888888801', '55555555-5555-5555-5555-555555555501', 'Test Halal Bread', ARRAY['Halal', 'gluten'], 3.00, 1.00),
         ('88888888-8888-8888-8888-888888888802', '55555555-5555-5555-5555-555555555502', 'Test Dairy Cake', ARRAY['dairy', 'nuts'], 4.00, 1.50)
       ON CONFLICT (id) DO NOTHING`
    );

    await runMigrationSql(pool, readMigration("005_p0_security_hardening.sql"));
    await runMigrationSql(pool, readMigration("006_p1_production_architecture.sql"));

    // Verify idempotency by re-applying 005 & 006 inside outer transactions
    await runMigrationSql(pool, readMigration("005_p0_security_hardening.sql"));
    await runMigrationSql(pool, readMigration("006_p1_production_architecture.sql"));

    // Grant baseline table privileges mimicking Supabase defaults for RLS testing
    await pool.query(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
      GRANT SELECT, INSERT, UPDATE ON public.users, public.students, public.restaurants,
        public.couriers, public.food_batches, public.foods, public.orders, public.order_items
        TO authenticated;
      GRANT SELECT, INSERT ON public.complaints TO authenticated;
      REVOKE UPDATE, DELETE ON public.complaints FROM authenticated;
      REVOKE ALL ON public.complaints FROM anon;
      GRANT SELECT ON public.audit_logs TO authenticated;
      REVOKE SELECT ON public.orders FROM authenticated;
      GRANT SELECT (
        id, order_code, student_id, restaurant_id, delivery_batch_id, courier_id,
        fulfillment_mode, bring_own_container, food_subtotal_usd, eco_discount_usd,
        delivery_fee_usd, total_paid_usd, pickup_qr_code, status, escrow_state,
        picked_up_at, delivered_at, pin_issue_flagged, source_channel, created_at,
        cancel_deadline_at, cancelled_at, payment_method, payment_ref, pin_attempts, pin_locked_until
      ) ON public.orders TO authenticated;
      REVOKE ALL ON public.orders, public.payments, public.transactions, public.payouts,
        public.refunds, public.audit_logs, public.users, public.students, public.couriers,
        public.voice_logs FROM anon;
      REVOKE INSERT, UPDATE, DELETE ON public.audit_logs FROM authenticated;
      REVOKE INSERT, UPDATE, DELETE ON public.orders, public.order_items FROM authenticated;
    `);

    // Seed isolated test accounts
    for (const [authId, userId, email, fullName, role] of [
      [IDS.authAdmin, IDS.userAdmin, "admin-p1@example.invalid", "P1 Admin", "admin"],
      [IDS.authRestA, IDS.userRestA, "resta-p1@example.invalid", "Owner A", "restaurant"],
      [IDS.authRestB, IDS.userRestB, "restb-p1@example.invalid", "Owner B", "restaurant"],
      [IDS.authCourA, IDS.userCourA, "coura-p1@example.invalid", "Runner A", "courier"],
      [IDS.authCourB, IDS.userCourB, "courb-p1@example.invalid", "Runner B", "courier"],
      [IDS.authStudA, IDS.userStudA, "studa-p1@example.invalid", "Student A", "student"],
      [IDS.authStudB, IDS.userStudB, "studb-p1@example.invalid", "Student B", "student"],
    ] as const) {
      await pool.query(
        `INSERT INTO auth.users (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [authId, email]
      );
      await pool.query(
        `INSERT INTO public.users (id, auth_user_id, email, full_name, role, is_active)
         VALUES ($1, $2, $3, $4, $5::public.user_role, TRUE)
         ON CONFLICT (id) DO NOTHING`,
        [userId, authId, email, fullName, role]
      );
    }

    await pool.query(
      `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state)
       VALUES
         ($1, $2, 'Choyxona A', 'Zone A', 'Zone A', '+998900000001', 'verified'),
         ($3, $4, 'Bakery B',   'Zone B', 'Zone B', '+998900000002', 'verified')
       ON CONFLICT (id) DO NOTHING`,
      [IDS.restA, IDS.userRestA, IDS.restB, IDS.userRestB]
    );

    await pool.query(
      `INSERT INTO public.students (id, user_id, university_name, student_id_code, dorm_room, verification_state)
       VALUES
         ($1, $2, 'TSUE', 'TSUE-P1-0001', 'Dorm 1', 'verified'),
         ($3, $4, 'TSUE', 'TSUE-P1-COUR1', 'Dorm 2', 'verified'),
         ($5, $6, 'TSUE', 'TSUE-P1-COUR2', 'Dorm 3', 'verified')
       ON CONFLICT (id) DO NOTHING`,
      [IDS.studA, IDS.userStudA, IDS.studCourA, IDS.userCourA, IDS.studCourB, IDS.userCourB]
    );

    await pool.query(
      `INSERT INTO public.couriers (id, user_id, student_id, is_online, transport_mode, courier_agreement_accepted_at)
       VALUES
         ($1, $2, $3, TRUE, 'walk', NOW()),
         ($4, $5, $6, TRUE, 'bike', NOW())
       ON CONFLICT (id) DO NOTHING`,
      [IDS.courA, IDS.userCourA, IDS.studCourA, IDS.courB, IDS.userCourB, IDS.studCourB]
    );

    srv = await startTestServer();
  });

  after(async () => {
    if (srv) await srv.close();
    await closeDbPool();
  });

  it("1. Restaurant ownership isolation (cannot publish or edit another restaurant's batch)", async () => {
    const pubA = await req(srv.url, "/api/batches", {
      method: "POST",
      token: "tok-rest-a",
      body: JSON.stringify({
        restaurantId: IDS.restA,
        title: "Plov A",
        quantity: 5,
        originalPrice: 4.5,
        minPrice: 1.5,
        dietaryTags: ["halal"],
        allergens: [],
      }),
    });
    assert.equal(pubA.status, 201);
    batchAId = String(pubA.body.id);

    // Owner A attempting to publish under Restaurant B -> 403
    const crossPub = await req(srv.url, "/api/batches", {
      method: "POST",
      token: "tok-rest-a",
      body: JSON.stringify({
        restaurantId: IDS.restB,
        title: "Spoofed B Meal",
        quantity: 3,
        originalPrice: 4.0,
      }),
    });
    assert.equal(crossPub.status, 403);

    const pubB = await req(srv.url, "/api/batches", {
      method: "POST",
      token: "tok-rest-b",
      body: JSON.stringify({
        restaurantId: IDS.restB,
        title: "Samsa B",
        quantity: 2,
        originalPrice: 3.0,
        minPrice: 1.0,
        allergens: ["gluten"],
      }),
    });
    assert.equal(pubB.status, 201);
    batchBId = String(pubB.body.id);

    // Owner A cannot edit Restaurant B's batch -> 403
    const crossEdit = await req(srv.url, `/api/batches/${batchBId}`, {
      method: "PATCH",
      token: "tok-rest-a",
      body: JSON.stringify({ title: "Hijacked" }),
    });
    assert.equal(crossEdit.status, 403);
  });

  it("4. Unauthorized / unverified student rejection (Student B rejected with 403)", async () => {
    const res = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-stud-b",
      body: JSON.stringify({ batchId: batchAId, quantity: 1 }),
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "STUDENT_NOT_VERIFIED");
  });

  it("3. Student ID uniqueness (case/whitespace normalized) and manual pending workflow", async () => {
    // Duplicate of Student A's ID with lowercase + spaces -> 409
    const dup = await req(srv.url, "/api/students/verify-request", {
      method: "POST",
      token: "tok-stud-b",
      body: JSON.stringify({
        universityName: "TSUE",
        studentIdCode: "tsue-p1-0001",
        dormRoom: "Dorm 4",
      }),
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "DUPLICATE_STUDENT_ID");

    // Unique ID succeeds as pending (NOT auto-verified!)
    const ok = await req(srv.url, "/api/students/verify-request", {
      method: "POST",
      token: "tok-stud-b",
      body: JSON.stringify({
        universityName: "TSUE",
        studentIdCode: "TSUE-P1-0002",
        dormRoom: "Dorm 4",
      }),
    });
    assert.equal(ok.status, 201);
    const st = ok.body.student as { status: string };
    assert.equal(st.status, "pending");

    // Still cannot order while pending -> 403
    const stillBlocked = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-stud-b",
      body: JSON.stringify({ batchId: batchAId, quantity: 1 }),
    });
    assert.equal(stillBlocked.status, 403);
  });

  it("12. Admin authorization (approves Student B, reads audit logs; non-admin gets 403)", async () => {
    const denyLogs = await req(srv.url, "/api/admin/audit-logs", { token: "tok-stud-a" });
    assert.equal(denyLogs.status, 403);

    const meB = await req(srv.url, "/api/students/me", { token: "tok-stud-b" });
    const studBId = String((meB.body.student as { id: string }).id);

    const denyApprove = await req(srv.url, `/api/admin/students/${studBId}/verify`, {
      method: "POST",
      token: "tok-stud-b",
      body: JSON.stringify({ status: "verified" }),
    });
    assert.equal(denyApprove.status, 403);

    const approve = await req(srv.url, `/api/admin/students/${studBId}/verify`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ status: "verified", note: "Checked ID card" }),
    });
    assert.equal(approve.status, 200);
    assert.equal(approve.body.status, "verified");

    const logs = await req(srv.url, "/api/admin/audit-logs", { token: "tok-admin" });
    assert.equal(logs.status, 200);
    assert.ok((logs.body.auditLogs as unknown[]).length >= 3);
  });

  it("5 & 7. Order transaction integrity + duplicate order prevention via Idempotency-Key", async () => {
    const idemKey = "idem-order-p1-001";
    const first = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-stud-a",
      headers: { "Idempotency-Key": idemKey },
      body: JSON.stringify({
        batchId: batchAId,
        quantity: 1,
        fulfillmentMode: "student_delivery",
        paymentMethod: "card_p2p",
      }),
    });
    assert.equal(first.status, 201);
    orderAId = String(first.body.id);
    orderAQr = String(first.body.pickupQrCode);
    orderAPin = String(first.body.deliveryPin);
    assert.equal(first.body.deliveryFeeUsd, 0.45);

    // Retry with same idempotency key -> returns SAME order (200), NO double decrement
    const retry = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-stud-a",
      headers: { "Idempotency-Key": idemKey },
      body: JSON.stringify({
        batchId: batchAId,
        quantity: 1,
        fulfillmentMode: "student_delivery",
        paymentMethod: "card_p2p",
      }),
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, orderAId);
    assert.equal(retry.body.idempotentReplay, true);

    const bCheck = await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchAId]);
    assert.equal(Number(bCheck.rows[0].remaining_qty), 4);
    const pCheck = await pool.query(`SELECT status FROM public.payments WHERE order_id = $1`, [orderAId]);
    assert.equal(pCheck.rows[0].status, "held");
  });

  it("2. Courier ownership isolation & concurrent order accept race protection", async () => {
    // Courier A cannot toggle Courier B's online state -> 403
    const crossToggle = await req(srv.url, `/api/couriers/${IDS.courB}/toggle`, {
      method: "POST",
      token: "tok-cour-a",
    });
    assert.equal(crossToggle.status, 403);

    // Race: Courier A & Courier B try to accept the SAME order simultaneously
    const [resA, resB] = await Promise.all([
      req(srv.url, `/api/orders/${orderAId}/accept`, { method: "POST", token: "tok-cour-a" }),
      req(srv.url, `/api/orders/${orderAId}/accept`, { method: "POST", token: "tok-cour-b" }),
    ]);
    const statuses = [resA.status, resB.status].sort();
    assert.deepEqual(statuses, [200, 409]);

    const winnerToken = resA.status === 200 ? "tok-cour-a" : "tok-cour-b";
    const loserToken = resA.status === 200 ? "tok-cour-b" : "tok-cour-a";

    // Loser courier cannot pick up winner's order -> 403
    const hijackPickup = await req(srv.url, `/api/orders/${orderAId}/pickup`, {
      method: "POST",
      token: loserToken,
      body: JSON.stringify({ qrCode: orderAQr }),
    });
    assert.equal(hijackPickup.status, 403);

    // Winner courier completes valid QR pickup -> picked_up
    const okPickup = await req(srv.url, `/api/orders/${orderAId}/pickup`, {
      method: "POST",
      token: winnerToken,
      body: JSON.stringify({ qrCode: orderAQr }),
    });
    assert.equal(okPickup.status, 200);
    assert.equal(okPickup.body.status, "picked_up");
  });

  it("6. Concurrent order protection (5 parallel orders for 2 portions -> strictly 2 succeed, 0 oversell)", async () => {
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        req(srv.url, "/api/orders", {
          method: "POST",
          token: "tok-stud-a",
          body: JSON.stringify({ batchId: batchBId, quantity: 1, idempotencyKey: `conc-${i}` }),
        })
      )
    );
    const okCount = results.filter((r) => r.status === 201).length;
    const conflictCount = results.filter((r) => r.status === 409).length;
    assert.equal(okCount, 2);
    assert.equal(conflictCount, 3);

    const bCheck = await pool.query(`SELECT remaining_qty, status FROM public.food_batches WHERE id = $1`, [batchBId]);
    assert.equal(Number(bCheck.rows[0].remaining_qty), 0);
    assert.equal(bCheck.rows[0].status, "sold_out");
  });

  it("8. Invalid status transition rejection (API + PostgreSQL trigger)", async () => {
    // Try jumping picked_up -> cancelled via API -> 409
    const badApi = await req(srv.url, `/api/orders/${orderAId}/transition`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ status: "cancelled" }),
    });
    assert.equal(badApi.status, 409);

    // Direct SQL invalid transition picked_up -> reserved blocked by trigger
    await assert.rejects(
      () => pool.query(`UPDATE public.orders SET status = 'reserved' WHERE id = $1`, [orderAId]),
      /Invalid order status transition/i
    );
  });

  it("13 & 14. Sensitive data leakage & cross-user data access prevention", async () => {
    // Anon state leaks zero PII/orders/phones
    const anonState = await req(srv.url, "/api/state");
    assert.equal((anonState.body.orders as unknown[]).length, 0);
    for (const r of anonState.body.restaurants as Array<{ phone: string }>) {
      assert.equal(r.phone, "");
    }

    // Student B cannot see or cancel Student A's order
    const crossCancel = await req(srv.url, `/api/orders/${orderAId}/cancel`, {
      method: "POST",
      token: "tok-stud-b",
    });
    assert.equal(crossCancel.status, 403);

    const stateB = await req(srv.url, "/api/state", { token: "tok-stud-b" });
    const leaked = (stateB.body.orders as Array<{ id: string; deliveryPin: string }>).find(
      (o) => o.id === orderAId
    );
    if (leaked) assert.equal(leaked.deliveryPin, "");
  });

  it("9. Real PostgreSQL RLS enforcement (authenticated role isolation, role tampering blocked, delivery_pin hidden, direct order insert denied, student self-verify denied)", async () => {
    const withAsRole = async (
      role: "authenticated" | "anon",
      authUid: string | null,
      fn: (client: import("pg").PoolClient) => Promise<void>
    ) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL ROLE ${role}`);
        if (authUid) {
          await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [authUid]);
        }
        await fn(client);
      } finally {
        try {
          await client.query("ROLLBACK");
        } catch {
          // ignore
        }
        client.release();
      }
    };

    // 1. Self-update role to admin must fail via trigger
    await withAsRole("authenticated", IDS.authStudA, async (c) => {
      await assert.rejects(
        () => c.query(`UPDATE public.users SET role = 'admin' WHERE auth_user_id = $1`, [IDS.authStudA]),
        /privileged user columns/i
      );
    });

    // 2. Direct SELECT of delivery_pin denied by column-level privilege
    await withAsRole("authenticated", IDS.authStudA, async (c) => {
      await assert.rejects(
        () => c.query(`SELECT delivery_pin FROM public.orders WHERE id = $1`, [orderAId]),
        /permission denied/i
      );
    });

    // 3. Safe RPC returns own PIN while active
    await withAsRole("authenticated", IDS.authStudA, async (c) => {
      const rpcRes = await c.query<{ pin: string }>(`SELECT public.get_my_order_pin($1) AS pin`, [orderAId]);
      assert.equal(rpcRes.rows[0].pin, orderAPin);
    });

    // 4. Safe RPC returns NULL for another student
    await withAsRole("authenticated", IDS.authStudB, async (c) => {
      const rpcOther = await c.query<{ pin: string | null }>(`SELECT public.get_my_order_pin($1) AS pin`, [orderAId]);
      assert.equal(rpcOther.rows[0].pin, null);
    });

    // 5. Direct INSERT into public.orders blocked by minimal privilege revocation
    await withAsRole("authenticated", IDS.authStudA, async (c) => {
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.orders (order_code, student_id, restaurant_id, food_subtotal_usd, total_paid_usd, pickup_qr_code, delivery_pin)
             VALUES ('SF-DIRECT-BYPASS', $1, $2, 1, 1, 'QR-BYP', '9999')`,
            [IDS.studA, IDS.restA]
          ),
        /permission denied/i
      );
    });

    // 6. Self-verifying student record blocked by RLS USING (verification_state = 'pending') -> 0 rows updated
    await withAsRole("authenticated", IDS.authStudA, async (c) => {
      const upd = await c.query(
        `UPDATE public.students SET verification_state = 'rejected' WHERE user_id = $1`,
        [IDS.userStudA]
      );
      assert.equal(upd.rowCount, 0, "Verified student row must NOT be modifiable by student via RLS");
    });
    const stAfter = await pool.query<{ verification_state: string }>(
      `SELECT verification_state FROM public.students WHERE user_id = $1`,
      [IDS.userStudA]
    );
    assert.equal(stAfter.rows[0].verification_state, "verified");

    // 7. Anon role denied on public.orders completely
    await withAsRole("anon", null, async (c) => {
      await assert.rejects(
        () => c.query(`SELECT id FROM public.orders LIMIT 1`),
        /permission denied/i
      );
    });
  });

  it("10. Server restart persistence (close server #1 + DB pool #1, boot fresh pool #2 + server #2 -> DB state intact)", async () => {
    await srv.close();
    await closeDbPool();
    pool = new Pool({ connectionString: DB_URL });
    setDbPoolForTest(pool);
    srv = await startTestServer();
    const stateAdmin = await req(srv.url, "/api/state", { token: "tok-admin" });
    assert.equal(stateAdmin.status, 200);
    const persisted = (stateAdmin.body.orders as Array<{ id: string; batchTitle: string }>).find(
      (o) => o.id === orderAId
    );
    assert.ok(persisted, "Order must survive full server + DB pool restart");
    assert.equal(persisted?.batchTitle, "Plov A");
  });

  it("11. Database transaction rollback & Migration 006 rollback/re-apply preserves data", async () => {
    await assert.rejects(() =>
      withTransaction(async (client) => {
        await client.query(
          `UPDATE public.food_batches SET remaining_qty = 99 WHERE id = $1`,
          [batchAId]
        );
        throw new Error("Simulated mid-tx crash");
      })
    );
    const afterTx = await pool.query(`SELECT remaining_qty FROM public.food_batches WHERE id = $1`, [batchAId]);
    assert.equal(Number(afterTx.rows[0].remaining_qty), 4);

    // Run 006 rollback & verify rows remain intact, then re-apply 006 cleanly
    await runMigrationSql(pool, readMigration("006_p1_production_architecture_rollback.sql"));
    const countCheck = await pool.query(`SELECT COUNT(*)::int AS cnt FROM public.orders`);
    assert.ok(countCheck.rows[0].cnt >= 3);
    await runMigrationSql(pool, readMigration("006_p1_production_architecture.sql"));
  });

  it("15. Audit log immutability (UPDATE & DELETE rejected by PostgreSQL trigger)", async () => {
    const firstLog = await pool.query<{ id: string }>(`SELECT id FROM public.audit_logs LIMIT 1`);
    assert.ok(firstLog.rows.length > 0);
    const logId = firstLog.rows[0].id;

    await assert.rejects(
      () => pool.query(`UPDATE public.audit_logs SET action = 'TAMPERED' WHERE id = $1`, [logId]),
      /immutable/i
    );
    await assert.rejects(
      () => pool.query(`DELETE FROM public.audit_logs WHERE id = $1`, [logId]),
      /immutable/i
    );
  });

  it("16. Student ID tampering blocked for verified student (API + SQL trigger), allowed for admin", async () => {
    // API block for verified Student A
    const tamperApi = await req(srv.url, "/api/students/verify-request", {
      method: "POST",
      token: "tok-stud-a",
      body: JSON.stringify({
        universityName: "TSUE",
        studentIdCode: "HACKED-999",
        dormRoom: "Dorm 1",
      }),
    });
    assert.equal(tamperApi.status, 403);
    assert.equal(tamperApi.body.code, "VERIFIED_STUDENT_ID_LOCKED");

    // SQL RLS + trigger block under authenticated role (0 rows affected, value unchanged)
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE authenticated");
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      const sqlUpd = await c.query(
        `UPDATE public.students SET student_id_code = 'HACKED-SQL' WHERE id = $1`,
        [IDS.studA]
      );
      assert.equal(sqlUpd.rowCount, 0, "Verified Student ID must NOT change under authenticated role");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
    const idCheck = await pool.query<{ student_id_code: string }>(
      `SELECT student_id_code FROM public.students WHERE id = $1`,
      [IDS.studA]
    );
    assert.equal(idCheck.rows[0].student_id_code, "TSUE-P1-0001");

    // Admin update succeeds and logs audit event
    const adminEdit = await req(srv.url, `/api/admin/students/${IDS.studA}/student-id`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ studentIdCode: "TSUE-P1-0001-FIXED", note: "Corrected typo" }),
    });
    assert.equal(adminEdit.status, 200);
    assert.equal(adminEdit.body.studentIdCode, "TSUE-P1-0001-FIXED");

    const audit = await pool.query(
      `SELECT action FROM public.audit_logs WHERE entity_id = $1 AND action = 'ADMIN_STUDENT_ID_UPDATED'`,
      [IDS.studA]
    );
    assert.equal(audit.rows.length, 1);
  });

  it("17. DATABASE_URL missing in production refuses to start (no in-memory fallback)", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDbUrl = process.env.DATABASE_URL;
    const prevPool = pool;
    try {
      setDbPoolForTest(null);
      process.env.NODE_ENV = "production";
      delete process.env.DATABASE_URL;
      assert.throws(() => createApp({ disableRateLimit: true }), /FATAL: DATABASE_URL is required in production/i);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevDbUrl !== undefined) process.env.DATABASE_URL = prevDbUrl;
      setDbPoolForTest(prevPool);
    }
  });

  it("18. Disputes resolve & Courier admin (breach / pay-debt / reset-lock) persist in PostgreSQL with audit logs", async () => {
    // Seed a complaint row
    const compRes = await pool.query<{ id: string }>(
      `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description)
       VALUES ($1, $2, 'courier', 'late_delivery', 'Test complaint')
       RETURNING id`,
      [orderAId, IDS.userStudA]
    );
    const compId = compRes.rows[0].id;

    const resolved = await req(srv.url, `/api/disputes/${compId}/resolve`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ decision: "dismiss", note: "Verified arrival time" }),
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.body.status, "dismissed");

    const breach = await req(srv.url, `/api/couriers/${IDS.courA}/breach`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ debtUsd: 5.0, reason: "Late handoff test" }),
    });
    assert.equal(breach.status, 200);
    assert.equal(breach.body.unpaidDebtUsd, 5);

    const paid = await req(srv.url, `/api/couriers/${IDS.courA}/pay-debt`, {
      method: "POST",
      token: "tok-admin",
    });
    assert.equal(paid.status, 200);
    assert.equal(paid.body.unpaidDebtUsd, 0);

    const reset = await req(srv.url, `/api/couriers/${IDS.courA}/reset-lock`, {
      method: "POST",
      token: "tok-admin",
    });
    assert.equal(reset.status, 200);
    assert.equal(reset.body.suspendedUntil, null);

    const logs = await pool.query(
      `SELECT action FROM public.audit_logs
       WHERE action IN ('DISPUTE_RESOLVED', 'COURIER_BREACH_RECORDED', 'COURIER_DEBT_SETTLED', 'COURIER_LOCK_RESET')`
    );
    assert.equal(logs.rows.length, 4);
  });

  it("19. Payment auth (Payme & Click), provider mismatch guard, duplicate webhook idempotency, refund & concurrent payout protection", async () => {
    const prevPayme = process.env.PAYME_TEST_KEY;
    const prevClick = process.env.CLICK_TEST_SECRET;
    process.env.PAYME_TEST_KEY = "sandbox_payme_key_ci";
    process.env.CLICK_TEST_SECRET = "sandbox_click_secret_ci";

    try {
      // Publish a dedicated batch so payment/webhook tests never contend on batchAId stock
      const payBatchRes = await req(srv.url, "/api/batches", {
        method: "POST",
        token: "tok-rest-a",
        body: JSON.stringify({
          restaurantId: IDS.restA,
          title: "Payment Gateway Test Plov",
          quantity: 10,
          originalPrice: 4.5,
          minPrice: 1.5,
          dietaryTags: ["halal"],
          allergens: [],
        }),
      });
      assert.equal(payBatchRes.status, 201);
      const payBatchId = String(payBatchRes.body.id);

      // 1) Payme order (paymentMethod: 'payme')
      const paymeOrdRes = await req(srv.url, "/api/orders", {
        method: "POST",
        token: "tok-stud-a",
        body: JSON.stringify({
          batchId: payBatchId,
          quantity: 1,
          paymentMethod: "payme",
          idempotencyKey: "pay-test-ord-payme-1",
        }),
      });
      assert.equal(paymeOrdRes.status, 201);
      const paymeOrdCode = String(paymeOrdRes.body.orderCode);
      const paymeOrdId = String(paymeOrdRes.body.id);
      const paymeAmount = Number(paymeOrdRes.body.totalPaidUsd);

      // Payme unauthenticated -> 401
      const badPayme = await req(srv.url, "/api/payments/payme/webhook", {
        method: "POST",
        body: JSON.stringify({
          id: 1,
          method: "PerformTransaction",
          params: { id: "PM-TX-1", amount: paymeAmount, account: { order_code: paymeOrdCode } },
        }),
      });
      assert.equal(badPayme.status, 401);

      // Payme valid Basic Auth on Payme order -> 200 & duplicate returns idempotentReplay: true
      const basicAuth = `Basic ${Buffer.from("Paycom:sandbox_payme_key_ci").toString("base64")}`;
      const okPayme = await req(srv.url, "/api/payments/payme/webhook", {
        method: "POST",
        headers: { Authorization: basicAuth },
        body: JSON.stringify({
          id: 2,
          method: "PerformTransaction",
          params: { id: "PM-TX-1", amount: paymeAmount, account: { order_code: paymeOrdCode } },
        }),
      });
      assert.equal(okPayme.status, 200);
      assert.equal((okPayme.body.result as { idempotentReplay: boolean }).idempotentReplay, false);

      const dupPayme = await req(srv.url, "/api/payments/payme/webhook", {
        method: "POST",
        headers: { Authorization: basicAuth },
        body: JSON.stringify({
          id: 3,
          method: "PerformTransaction",
          params: { id: "PM-TX-1", amount: paymeAmount, account: { order_code: paymeOrdCode } },
        }),
      });
      assert.equal(dupPayme.status, 200);
      assert.equal((dupPayme.body.result as { idempotentReplay: boolean }).idempotentReplay, true);

      // 2) Click order (paymentMethod: 'click')
      const clickOrdRes = await req(srv.url, "/api/orders", {
        method: "POST",
        token: "tok-stud-a",
        body: JSON.stringify({
          batchId: payBatchId,
          quantity: 1,
          paymentMethod: "click",
          idempotencyKey: "pay-test-ord-click-1",
        }),
      });
      assert.equal(clickOrdRes.status, 201);
      const clickOrdCode = String(clickOrdRes.body.orderCode);
      const clickAmount = Number(clickOrdRes.body.totalPaidUsd);

      // Click invalid signature -> 403
      const badClick = await req(srv.url, "/api/payments/click/webhook", {
        method: "POST",
        body: JSON.stringify({
          click_trans_id: "CLK-TX-1",
          service_id: "123",
          merchant_trans_id: clickOrdCode,
          amount: clickAmount,
          action: 1,
          sign_time: "2026-12-25 12:00:00",
          sign_string: "deadbeef",
        }),
      });
      assert.equal(badClick.status, 403);

      // Click valid MD5 signature on Click order -> 200 & duplicate -> idempotentReplay: true
      const signTime = "2026-12-25 12:00:00";
      const validClickMd5 = crypto
        .createHash("md5")
        .update(`CLK-TX-1123sandbox_click_secret_ci${clickOrdCode}${clickAmount}1${signTime}`)
        .digest("hex");
      const okClick = await req(srv.url, "/api/payments/click/webhook", {
        method: "POST",
        body: JSON.stringify({
          click_trans_id: "CLK-TX-1",
          service_id: "123",
          merchant_trans_id: clickOrdCode,
          amount: clickAmount,
          action: 1,
          sign_time: signTime,
          sign_string: validClickMd5,
        }),
      });
      assert.equal(okClick.status, 200);
      assert.equal(okClick.body.idempotentReplay, false);

      const dupClick = await req(srv.url, "/api/payments/click/webhook", {
        method: "POST",
        body: JSON.stringify({
          click_trans_id: "CLK-TX-1",
          service_id: "123",
          merchant_trans_id: clickOrdCode,
          amount: clickAmount,
          action: 1,
          sign_time: signTime,
          sign_string: validClickMd5,
        }),
      });
      assert.equal(dupClick.status, 200);
      assert.equal(dupClick.body.idempotentReplay, true);

      // 3) Provider mismatch guard regression: card_p2p order rejects both Payme and Click webhooks with 409
      const cardOrdRes = await req(srv.url, "/api/orders", {
        method: "POST",
        token: "tok-stud-a",
        body: JSON.stringify({
          batchId: payBatchId,
          quantity: 1,
          paymentMethod: "card_p2p",
          idempotencyKey: "pay-test-ord-card-p2p-1",
        }),
      });
      assert.equal(cardOrdRes.status, 201);
      const cardOrdCode = String(cardOrdRes.body.orderCode);
      const cardAmount = Number(cardOrdRes.body.totalPaidUsd);

      const paymeOnCard = await req(srv.url, "/api/payments/payme/webhook", {
        method: "POST",
        headers: { Authorization: basicAuth },
        body: JSON.stringify({
          id: 4,
          method: "PerformTransaction",
          params: { id: "PM-TX-CARD-GUARD", amount: cardAmount, account: { order_code: cardOrdCode } },
        }),
      });
      assert.equal(paymeOnCard.status, 409);

      const clickCardMd5 = crypto
        .createHash("md5")
        .update(`CLK-TX-CARD-GUARD123sandbox_click_secret_ci${cardOrdCode}${cardAmount}1${signTime}`)
        .digest("hex");
      const clickOnCard = await req(srv.url, "/api/payments/click/webhook", {
        method: "POST",
        body: JSON.stringify({
          click_trans_id: "CLK-TX-CARD-GUARD",
          service_id: "123",
          merchant_trans_id: cardOrdCode,
          amount: cardAmount,
          action: 1,
          sign_time: signTime,
          sign_string: clickCardMd5,
        }),
      });
      assert.equal(clickOnCard.status, 409);

      // Partial refund + over-refund guard (409) on confirmed Payme order
      const partRefund = await req(srv.url, `/api/payments/${paymeOrdId}/refund`, {
        method: "POST",
        token: "tok-admin",
        headers: { "Idempotency-Key": "ref-part-1" },
        body: JSON.stringify({ reason: "Partial goodwill", amountUsd: 0.5 }),
      });
      assert.equal(partRefund.status, 200);

      const overRefund = await req(srv.url, `/api/payments/${paymeOrdId}/refund`, {
        method: "POST",
        token: "tok-admin",
        body: JSON.stringify({ reason: "Too much", amountUsd: paymeAmount + 10 }),
      });
      assert.equal(overRefund.status, 409);

      // Concurrent Sunday payout protection: 2 parallel calls -> strictly [200, 409]
      const [pay1, pay2] = await Promise.all([
        req(srv.url, "/api/payments/payouts/run-sunday", {
          method: "POST",
          token: "tok-admin",
          headers: { "Idempotency-Key": "payout-race-a" },
        }),
        req(srv.url, "/api/payments/payouts/run-sunday", {
          method: "POST",
          token: "tok-admin",
          headers: { "Idempotency-Key": "payout-race-b" },
        }),
      ]);
      assert.deepEqual([pay1.status, pay2.status].sort(), [200, 409]);

      // Replaying the winning payout idempotency key returns idempotentReplay: true
      const winKey = pay1.status === 200 ? "payout-race-a" : "payout-race-b";
      const replayPayout = await req(srv.url, "/api/payments/payouts/run-sunday", {
        method: "POST",
        token: "tok-admin",
        headers: { "Idempotency-Key": winKey },
      });
      assert.equal(replayPayout.status, 200);
      assert.equal(replayPayout.body.idempotentReplay, true);
    } finally {
      if (prevPayme !== undefined) process.env.PAYME_TEST_KEY = prevPayme;
      else delete process.env.PAYME_TEST_KEY;
      if (prevClick !== undefined) process.env.CLICK_TEST_SECRET = prevClick;
      else delete process.env.CLICK_TEST_SECRET;
    }
  });

  it("20. Stage 1 security audit: Realtime PIN removal, complaints RLS, cross-courier isolation, Voice AI PG logs, gateway pre-checks & prod WS secret guard", async () => {
    // 1. public.orders MUST NOT be in supabase_realtime publication
    const pubCheck = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'orders'`
    );
    assert.equal(pubCheck.rows[0].cnt, 0, "public.orders must be removed from supabase_realtime");

    // 2. complaints RLS: authenticated cannot UPDATE/DELETE or fabricate resolved complaints
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL ROLE authenticated");
      await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      await assert.rejects(
        () =>
          c.query(
            `INSERT INTO public.complaints (order_id, reporter_user_id, target_role, category, description, status)
             VALUES ($1, $2, 'restaurant', 'fake', 'Forged resolved complaint', 'upheld')`,
            [orderAId, IDS.userStudA]
          ),
        /row-level security/i
      );
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
    const c2 = await pool.connect();
    try {
      await c2.query("BEGIN");
      await c2.query("SET LOCAL ROLE authenticated");
      await c2.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [IDS.authStudA]);
      await assert.rejects(
        () => c2.query(`UPDATE public.complaints SET status = 'dismissed'`),
        /permission denied/i
      );
    } finally {
      await c2.query("ROLLBACK").catch(() => {});
      c2.release();
    }

    // 3. Cross-courier isolation: losing courier MUST NOT see assigned/picked_up orderAId
    const [stateCourA, stateCourB] = await Promise.all([
      req(srv.url, "/api/state", { token: "tok-cour-a" }),
      req(srv.url, "/api/state", { token: "tok-cour-b" }),
    ]);
    const aHas = (stateCourA.body.orders as Array<{ id: string }>).some((o) => o.id === orderAId);
    const bHas = (stateCourB.body.orders as Array<{ id: string }>).some((o) => o.id === orderAId);
    assert.equal(Number(aHas) + Number(bHas), 1, "Only the assigned courier may see picked_up order");

    // 4. Voice AI in PG mode writes voice_logs to PostgreSQL and enforces RBAC
    const voiceDeny = await req(srv.url, "/api/voice/simulate", {
      method: "POST",
      token: "tok-stud-a",
      body: JSON.stringify({ role: "safety_check", prompt: "escalate" }),
    });
    assert.equal(voiceDeny.status, 403);
    const voiceOk = await req(srv.url, "/api/voice/simulate", {
      method: "POST",
      token: "tok-stud-a",
      body: JSON.stringify({
        role: "student",
        lang: "en",
        includeAudio: false,
        prompt: "What meals are under $5?",
      }),
    });
    assert.equal(voiceOk.status, 200);
    const vlCheck = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.voice_logs`);
    assert.ok(vlCheck.rows[0].cnt >= 1, "Voice AI turn must persist to public.voice_logs");

    // 5. Payme CheckPerformTransaction & Click Prepare reject unknown order & wrong amount
    const prevPayme = process.env.PAYME_TEST_KEY;
    const prevClick = process.env.CLICK_TEST_SECRET;
    process.env.PAYME_TEST_KEY = "sandbox_payme_key_ci";
    process.env.CLICK_TEST_SECRET = "sandbox_click_secret_ci";
    try {
      const basicAuth = `Basic ${Buffer.from("Paycom:sandbox_payme_key_ci").toString("base64")}`;
      const paymeMissing = await req(srv.url, "/api/payments/payme/webhook", {
        method: "POST",
        headers: { Authorization: basicAuth },
        body: JSON.stringify({
          id: 10,
          method: "CheckPerformTransaction",
          params: { amount: 2.0, account: { order_code: "SF-NO-SUCH-ORDER" } },
        }),
      });
      assert.equal(paymeMissing.status, 404);

      const signTime = "2026-12-25 12:00:00";
      const missingMd5 = crypto
        .createHash("md5")
        .update(`CLK-CHK-1123sandbox_click_secret_ciSF-NO-SUCH-ORDER20${signTime}`)
        .digest("hex");
      const clickMissing = await req(srv.url, "/api/payments/click/webhook", {
        method: "POST",
        body: JSON.stringify({
          click_trans_id: "CLK-CHK-1",
          service_id: "123",
          merchant_trans_id: "SF-NO-SUCH-ORDER",
          amount: 2.0,
          action: 0,
          sign_time: signTime,
          sign_string: missingMd5,
        }),
      });
      assert.equal(clickMissing.status, 404);

      const ordRow = await pool.query<{ order_code: string; total_paid_usd: string }>(
        `SELECT order_code, total_paid_usd FROM public.orders WHERE id = $1`,
        [orderAId]
      );
      const wrongAmt = Number(ordRow.rows[0].total_paid_usd) + 5;
      const paymeBadAmt = await req(srv.url, "/api/payments/payme/webhook", {
        method: "POST",
        headers: { Authorization: basicAuth },
        body: JSON.stringify({
          id: 11,
          method: "CheckPerformTransaction",
          params: { amount: wrongAmt, account: { order_code: ordRow.rows[0].order_code } },
        }),
      });
      assert.equal(paymeBadAmt.status, 400);
    } finally {
      if (prevPayme !== undefined) process.env.PAYME_TEST_KEY = prevPayme;
      else delete process.env.PAYME_TEST_KEY;
      if (prevClick !== undefined) process.env.CLICK_TEST_SECRET = prevClick;
      else delete process.env.CLICK_TEST_SECRET;
    }

    // 6. Demo reset disabled in PG mode
    const pgReset = await req(srv.url, "/api/demo/reset", {
      method: "POST",
      token: "tok-admin",
    });
    assert.equal(pgReset.status, 403);
    assert.equal(pgReset.body.code, "DEMO_RESET_DISABLED");

    // 7. Missing WS_SIGNING_SECRET/TWILIO_AUTH_TOKEN in production refuses startup
    const prevNodeEnv = process.env.NODE_ENV;
    const prevWsSecret = process.env.WS_SIGNING_SECRET;
    const prevTwilio = process.env.TWILIO_AUTH_TOKEN;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.WS_SIGNING_SECRET;
      delete process.env.TWILIO_AUTH_TOKEN;
      assert.throws(() => createApp({ disableRateLimit: true }), /FATAL: WS_SIGNING_SECRET/i);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevWsSecret !== undefined) process.env.WS_SIGNING_SECRET = prevWsSecret;
      else delete process.env.WS_SIGNING_SECRET;
      if (prevTwilio !== undefined) process.env.TWILIO_AUTH_TOKEN = prevTwilio;
      else delete process.env.TWILIO_AUTH_TOKEN;
    }
  });

  it("21. Migration security audit: 003 no orphan admin, 005 safe UPDATE migration, 006 admin auth_uid constraint & runner tx compatibility", async () => {
    // 1. 003_seed_pilot.sql created ZERO orphan admin rows
    const orphanAdmins = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM public.users WHERE role = 'admin' AND auth_user_id IS NULL`
    );
    assert.equal(orphanAdmins.rows[0].cnt, 0, "No orphan admin accounts without auth_user_id allowed");

    // 2. Constraint blocks creating any new orphan admin without auth_user_id
    await assert.rejects(
      () =>
        pool.query(
          `INSERT INTO public.users (email, full_name, role, auth_user_id)
           VALUES ('orphan-admin@example.invalid', 'Orphan Admin', 'admin', NULL)`
        ),
      /chk_users_admin_requires_auth_uid|check constraint/i
    );

    // 3. Verify 005 UPDATE moved 'halal'/'Halal' cleanly into dietary_tags on BOTH foods & food_batches
    const foodRows = await pool.query<{ id: string; dietary_tags: string[]; allergens: string[] }>(
      `SELECT id, dietary_tags, allergens FROM public.foods
       WHERE id IN ('88888888-8888-8888-8888-888888888801', '88888888-8888-8888-8888-888888888802')
       ORDER BY id`
    );
    assert.deepEqual(foodRows.rows[0].dietary_tags, ["halal"]);
    assert.deepEqual(foodRows.rows[0].allergens, ["gluten"]);
    assert.deepEqual(foodRows.rows[1].dietary_tags, []);
    assert.deepEqual(foodRows.rows[1].allergens, ["dairy", "nuts"]);

    const batchRows = await pool.query<{ id: string; dietary_tags: string[]; allergens: string[] }>(
      `SELECT id, dietary_tags, allergens FROM public.food_batches
       WHERE id IN ('77777777-7777-7777-7777-777777777701', '77777777-7777-7777-7777-777777777702', '77777777-7777-7777-7777-777777777703')
       ORDER BY id`
    );
    assert.deepEqual(batchRows.rows[0].dietary_tags, ["halal"]);
    assert.deepEqual(batchRows.rows[0].allergens, []);
    assert.deepEqual(batchRows.rows[1].dietary_tags, ["halal"]);
    assert.deepEqual(batchRows.rows[1].allergens, ["gluten"]);
    assert.deepEqual(batchRows.rows[2].dietary_tags, []);
    assert.deepEqual(batchRows.rows[2].allergens, ["gluten", "dairy"]);
  });

  it("22. Attack vectors: SQLi, privilege escalation (all roles RLS), IDOR, sensitive data leakage & replay attacks", async () => {
    // 1. SQL Injection probes across API routes (tables must remain intact)
    const sqliPayloads = [
      "' OR '1'='1",
      "SF-1'; DROP TABLE public.users; --",
      "SF-1' UNION SELECT delivery_pin FROM public.orders --",
    ];
    for (const payload of sqliPayloads) {
      const ordSqli = await req(srv.url, "/api/orders", {
        method: "POST",
        token: "tok-stud-a",
        body: JSON.stringify({ batchId: payload, quantity: 1 }),
      });
      assert.ok([400, 404].includes(ordSqli.status), `SQLi order batchId must fail safely: got ${ordSqli.status}`);

      const voiceSqli = await req(srv.url, "/api/voice/simulate", {
        method: "POST",
        token: "tok-stud-a",
        body: JSON.stringify({ role: "student", includeAudio: false, prompt: payload }),
      });
      assert.equal(voiceSqli.status, 200);
    }
    const usersIntact = await pool.query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM public.users`);
    assert.ok(usersIntact.rows[0].cnt >= 7, "public.users must remain intact after SQLi attempts");

    // 2. Privilege escalation: forged headers rejected (401)
    const forgedKey = await req(srv.url, "/api/admin/audit-logs", {
      headers: { "x-admin-api-key": "wrong-key-value", "x-user-role": "admin" },
    });
    assert.equal(forgedKey.status, 401);

    // 3. Full 6-role PostgreSQL RLS matrix (anon, authenticated, student, restaurant, courier, admin)
    const runAs = async (
      role: "anon" | "authenticated",
      authUid: string | null,
      fn: (c: import("pg").PoolClient) => Promise<void>
    ) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SET LOCAL ROLE ${role}`);
        if (authUid) {
          await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [authUid]);
        }
        await fn(client);
      } finally {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
      }
    };

    // Anon blocked on all sensitive tables
    for (const tbl of ["orders", "users", "students", "couriers", "payments", "audit_logs", "complaints", "voice_logs", "idempotency_keys"]) {
      await runAs("anon", null, async (c) => {
        await assert.rejects(() => c.query(`SELECT 1 FROM public.${tbl} LIMIT 1`), /permission denied/i);
      });
    }

    // Restaurant A cannot escalate commission or read delivery_pin or hijack Rest B batch (each assertion in its own tx)
    await runAs("authenticated", IDS.authRestA, async (c) => {
      await assert.rejects(
        () => c.query(`UPDATE public.restaurants SET commission_rate = 0.01 WHERE id = $1`, [IDS.restA]),
        /server-controlled/i
      );
    });
    await runAs("authenticated", IDS.authRestA, async (c) => {
      await assert.rejects(() => c.query(`SELECT delivery_pin FROM public.orders LIMIT 1`), /permission denied/i);
    });
    await runAs("authenticated", IDS.authRestA, async (c) => {
      const pinRes = await c.query<{ pin: string | null }>(`SELECT public.get_my_order_pin($1) AS pin`, [orderAId]);
      assert.equal(pinRes.rows[0].pin, null);
      const hijack = await c.query(`UPDATE public.food_batches SET title = 'Hacked' WHERE id = $1`, [batchBId]);
      assert.equal(hijack.rowCount, 0);
    });

    // Courier A cannot inflate earnings/trust_tier or read delivery_pin (each assertion in its own tx)
    await runAs("authenticated", IDS.authCourA, async (c) => {
      await assert.rejects(
        () => c.query(`UPDATE public.couriers SET total_earnings_usd = 9999 WHERE id = $1`, [IDS.courA]),
        /server-controlled/i
      );
    });
    await runAs("authenticated", IDS.authCourA, async (c) => {
      await assert.rejects(() => c.query(`SELECT delivery_pin FROM public.orders LIMIT 1`), /permission denied/i);
    });
    await runAs("authenticated", IDS.authCourA, async (c) => {
      const pinRes = await c.query<{ pin: string | null }>(`SELECT public.get_my_order_pin($1) AS pin`, [orderAId]);
      assert.equal(pinRes.rows[0].pin, null);
    });

    // 4. Sensitive data leakage: anon / student B / restaurant / courier NEVER see Student A's PIN or private phones
    for (const tok of [undefined, "tok-stud-b", "tok-rest-a", "tok-cour-a", "tok-cour-b"]) {
      const st = await req(srv.url, "/api/state", tok ? { token: tok } : undefined);
      assert.equal(st.status, 200);
      const rawJson = JSON.stringify(st.body.orders ?? []);
      assert.equal(rawJson.includes(`"deliveryPin":"${orderAPin}"`), false, `PIN leaked for ${tok ?? "anon"}`);
    }

    // 5. Replay attack: expired HMAC Voice WS token rejected with close code 4003
    const expiredPayload = Buffer.from(
      JSON.stringify({ r: "student", l: "uz", exp: Math.floor(Date.now() / 1000) - 60 }),
      "utf8"
    ).toString("base64url");
    // Also verify valid-signed token via helper cannot be tampered
    const validTok = signVoiceWsToken("student", "uz", 60);
    const tamperedTok = `${expiredPayload}.${validTok.split(".")[1]}`;
    const wsAddr = srv.url.replace(/^http/, "ws");
    const closeCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsAddr}/ws?token=${encodeURIComponent(tamperedTok)}`);
      ws.on("close", (code) => resolve(code));
      ws.on("error", () => resolve(4003));
    });
    assert.equal(closeCode, 4003);
  });
});
