import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import { closeDbPool, setDbPoolForTest } from "../src/db/pool.js";
import { AuthActor } from "../src/middleware/security.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const DB_URL = (process.env.DATABASE_URL ?? "").trim();

const IDS = {
  authAdmin: "a8000000-0000-4000-8000-000000000000",
  authStudA: "a8000000-0000-4000-8000-000000000001", // verified adult student -> will apply & be approved
  authStudB: "a8000000-0000-4000-8000-000000000002", // verified adult student -> will apply & be approved (for race)
  authStudC: "a8000000-0000-4000-8000-000000000003", // verified adult student -> will be rejected
  authMinor: "a8000000-0000-4000-8000-000000000004", // verified 17yo student
  authUnver: "a8000000-0000-4000-8000-000000000005", // pending student verification
  authRestA: "a8000000-0000-4000-8000-000000000006",
  userAdmin: "b8000000-0000-4000-8000-000000000000",
  userStudA: "b8000000-0000-4000-8000-000000000001",
  userStudB: "b8000000-0000-4000-8000-000000000002",
  userStudC: "b8000000-0000-4000-8000-000000000003",
  userMinor: "b8000000-0000-4000-8000-000000000004",
  userUnver: "b8000000-0000-4000-8000-000000000005",
  userRestA: "b8000000-0000-4000-8000-000000000006",
  studA:     "c8000000-0000-4000-8000-000000000001",
  studB:     "c8000000-0000-4000-8000-000000000002",
  studC:     "c8000000-0000-4000-8000-000000000003",
  studMinor: "c8000000-0000-4000-8000-000000000004",
  studUnver: "c8000000-0000-4000-8000-000000000005",
  restA:     "e8000000-0000-4000-8000-000000000006",
};

const ACTORS: Record<string, AuthActor> = {
  "tok-admin": { authenticated: true, authUserId: IDS.authAdmin, userId: IDS.userAdmin, email: "adm@t007api.invalid", fullName: "Admin 007", role: "admin", isActive: true, authMode: "supabase_jwt" },
  "tok-sa":    { authenticated: true, authUserId: IDS.authStudA, userId: IDS.userStudA, email: "sa@t007api.invalid",  fullName: "Stud A",    role: "student", isActive: true, authMode: "supabase_jwt" },
  "tok-sb":    { authenticated: true, authUserId: IDS.authStudB, userId: IDS.userStudB, email: "sb@t007api.invalid",  fullName: "Stud B",    role: "student", isActive: true, authMode: "supabase_jwt" },
  "tok-sc":    { authenticated: true, authUserId: IDS.authStudC, userId: IDS.userStudC, email: "sc@t007api.invalid",  fullName: "Stud C",    role: "student", isActive: true, authMode: "supabase_jwt" },
  "tok-minor": { authenticated: true, authUserId: IDS.authMinor, userId: IDS.userMinor, email: "mi@t007api.invalid",  fullName: "Minor",     role: "student", isActive: true, authMode: "supabase_jwt" },
  "tok-unver": { authenticated: true, authUserId: IDS.authUnver, userId: IDS.userUnver, email: "uv@t007api.invalid",  fullName: "Unver",     role: "student", isActive: true, authMode: "supabase_jwt" },
  "tok-ra":    { authenticated: true, authUserId: IDS.authRestA, userId: IDS.userRestA, email: "ra@t007api.invalid",  fullName: "Rest A",    role: "restaurant", isActive: true, authMode: "supabase_jwt" },
};

function readMigration(name: string): string {
  return fs.readFileSync(path.join(repoRoot, "supabase/migrations", name), "utf8");
}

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
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  return { status: resp.status, body };
}

function dobYearsAgo(years: number): string {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  return d.toISOString().slice(0, 10);
}

describe("007 Phase 2 — Student-Courier Backend API (PG 17.12)", { skip: !DB_URL }, () => {
  let pool: Pool;
  let srv: { url: string; wsUrl: string; broadcastState: () => void; close: () => Promise<void> };
  const prevAdminApiKey = process.env.ADMIN_API_KEY;
  let batchId = "";
  let courAId = "";
  let courBId = "";
  let courCId = "";
  let orderAId = "";
  let orderC1Id = "";
  let orderC1Qr = "";
  let orderC1Pin = "";
  let orderC2Id = "";

  before(async () => {
    pool = new Pool({ connectionString: DB_URL });
    const ver = await pool.query<{ version: string }>(`SELECT version()`);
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
    ]) {
      await runInTx(pool, readMigration(f));
    }

    await pool.query(
      `INSERT INTO auth.users (id, email) VALUES
         ($1, 'adm@t007api.invalid'), ($2, 'sa@t007api.invalid'), ($3, 'sb@t007api.invalid'),
         ($4, 'sc@t007api.invalid'), ($5, 'mi@t007api.invalid'), ($6, 'uv@t007api.invalid'),
         ($7, 'ra@t007api.invalid')`,
      [IDS.authAdmin, IDS.authStudA, IDS.authStudB, IDS.authStudC, IDS.authMinor, IDS.authUnver, IDS.authRestA]
    );
    await pool.query(
      `INSERT INTO public.users (id, auth_user_id, email, full_name, role) VALUES
         ($1, $8,  'adm@t007api.invalid', 'Admin 007', 'admin'),
         ($2, $9,  'sa@t007api.invalid',  'Stud A',    'student'),
         ($3, $10, 'sb@t007api.invalid',  'Stud B',    'student'),
         ($4, $11, 'sc@t007api.invalid',  'Stud C',    'student'),
         ($5, $12, 'mi@t007api.invalid',  'Minor',     'student'),
         ($6, $13, 'uv@t007api.invalid',  'Unver',     'student'),
         ($7, $14, 'ra@t007api.invalid',  'Rest A',    'restaurant')`,
      [
        IDS.userAdmin, IDS.userStudA, IDS.userStudB, IDS.userStudC, IDS.userMinor, IDS.userUnver, IDS.userRestA,
        IDS.authAdmin, IDS.authStudA, IDS.authStudB, IDS.authStudC, IDS.authMinor, IDS.authUnver, IDS.authRestA,
      ]
    );
    await pool.query(
      `INSERT INTO public.students (id, user_id, university_name, student_id_code, dorm_room, verification_state) VALUES
         ($1, $6,  'TSUE', 'API007-SA', 'Dorm 1', 'verified'),
         ($2, $7,  'TSUE', 'API007-SB', 'Dorm 2', 'verified'),
         ($3, $8,  'TSUE', 'API007-SC', 'Dorm 3', 'verified'),
         ($4, $9,  'TSUE', 'API007-MI', 'Dorm 4', 'verified'),
         ($5, $10, 'TSUE', 'API007-UV', 'Dorm 5', 'pending')`,
      [
        IDS.studA, IDS.studB, IDS.studC, IDS.studMinor, IDS.studUnver,
        IDS.userStudA, IDS.userStudB, IDS.userStudC, IDS.userMinor, IDS.userUnver,
      ]
    );
    await pool.query(
      `INSERT INTO public.restaurants (id, owner_user_id, name, address, campus_zone, phone, verification_state)
       VALUES ($1, $2, 'Choyxona 007', 'Campus 1', 'Zone A', '+998000008001', 'verified')`,
      [IDS.restA, IDS.userRestA]
    );

    process.env.ADMIN_API_KEY = "test-p23-admin-key";
    const { server, broadcastState } = createApp({
      disableRateLimit: true,
      tokenVerifier: async (t) => ACTORS[t] ?? null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    srv = {
      url: `http://127.0.0.1:${addr.port}`,
      wsUrl: `ws://127.0.0.1:${addr.port}`,
      broadcastState,
      close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    };

    const pub = await req(srv.url, "/api/batches", {
      method: "POST",
      token: "tok-ra",
      body: JSON.stringify({
        restaurantId: IDS.restA,
        title: "Plov 007",
        quantity: 20,
        originalPrice: 4.0,
        minPrice: 1.5,
        dietaryTags: ["halal"],
      }),
    });
    assert.equal(pub.status, 201);
    batchId = String(pub.body.id);
  });

  after(async () => {
    if (prevAdminApiKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = prevAdminApiKey;
    if (srv) await srv.close();
    await closeDbPool();
  });

  it("1. not_applied state: capabilities accurate, ordering works, courier endpoints blocked", async () => {
    const me = await req(srv.url, "/api/auth/me", { token: "tok-sa" });
    assert.equal(me.status, 200);
    const caps = me.body.capabilities as Record<string, unknown>;
    assert.equal(caps.canOrder, true);
    assert.equal(caps.courierStatus, "not_applied");
    assert.equal(caps.canApplyAsCourier, true);
    assert.equal(caps.canDeliver, false);

    const cme = await req(srv.url, "/api/couriers/me", { token: "tok-sa" });
    assert.equal(cme.status, 200);
    assert.equal(cme.body.status, "not_applied");
    assert.equal(cme.body.courier, null);

    // Ordering works in not_applied state
    const ord = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "student_delivery", idempotencyKey: "api007-sa-1" }),
    });
    assert.equal(ord.status, 201);
    orderAId = String(ord.body.id);

    // Courier pools blocked
    assert.equal((await req(srv.url, "/api/orders/courier/available", { token: "tok-sa" })).status, 403);
    assert.equal((await req(srv.url, "/api/orders/courier/assigned", { token: "tok-sa" })).status, 403);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sa", body: JSON.stringify({ isOnline: true }) })).status, 403);
    assert.equal((await req(srv.url, "/api/voice/simulate", { method: "POST", token: "tok-sa", body: JSON.stringify({ role: "courier", prompt: "hi" }) })).status, 403);
  });

  it("2. Apply validation: underage, unverified & missing declaration rejected; valid adult -> pending; ordering continues", async () => {
    // Missing legalEligibilityDeclared -> 400
    const badDecl = await req(srv.url, "/api/couriers/apply", {
      method: "POST",
      token: "tok-sa",
      body: JSON.stringify({ dateOfBirth: dobYearsAgo(21), legalEligibilityDeclared: false }),
    });
    assert.equal(badDecl.status, 400);

    // Invalid calendar date -> 400
    const badDob = await req(srv.url, "/api/couriers/apply", {
      method: "POST",
      token: "tok-sa",
      body: JSON.stringify({ dateOfBirth: "2002-02-31", legalEligibilityDeclared: true }),
    });
    assert.equal(badDob.status, 400);

    // Underage (< 18) -> 400 UNDERAGE_APPLICANT
    const minor = await req(srv.url, "/api/couriers/apply", {
      method: "POST",
      token: "tok-minor",
      body: JSON.stringify({ dateOfBirth: dobYearsAgo(17), legalEligibilityDeclared: true }),
    });
    assert.equal(minor.status, 400);
    assert.equal(minor.body.code, "UNDERAGE_APPLICANT");

    // Unverified student -> 403 STUDENT_NOT_VERIFIED
    const unver = await req(srv.url, "/api/couriers/apply", {
      method: "POST",
      token: "tok-unver",
      body: JSON.stringify({ dateOfBirth: dobYearsAgo(20), legalEligibilityDeclared: true }),
    });
    assert.equal(unver.status, 403);
    assert.equal(unver.body.code, "STUDENT_NOT_VERIFIED");

    // Valid adult verified applications (A, B, C) -> 201 pending
    for (const [tok, mode] of [["tok-sa", "walk"], ["tok-sb", "bike"], ["tok-sc", "walk"]] as const) {
      const appRes = await req(srv.url, "/api/couriers/apply", {
        method: "POST",
        token: tok,
        body: JSON.stringify({ dateOfBirth: dobYearsAgo(21), transportMode: mode, currentZone: "Zone A", legalEligibilityDeclared: true, termsVersion: "v1" }),
      });
      assert.equal(appRes.status, 201);
      assert.equal(appRes.body.status, "pending");
      const rawCour = appRes.body.courier as Record<string, unknown>;
      assert.equal("date_of_birth" in rawCour, false);
      assert.equal("dateOfBirth" in rawCour, false);
      if (tok === "tok-sa") courAId = String(rawCour.id);
      if (tok === "tok-sb") courBId = String(rawCour.id);
      if (tok === "tok-sc") courCId = String(rawCour.id);
    }

    // Duplicate apply while pending -> 409
    const dup = await req(srv.url, "/api/couriers/apply", {
      method: "POST",
      token: "tok-sa",
      body: JSON.stringify({ dateOfBirth: dobYearsAgo(21), legalEligibilityDeclared: true }),
    });
    assert.equal(dup.status, 409);

    // Ordering still works while pending; courier actions still blocked
    const ordPending = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-sa",
      body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "self_pickup", idempotencyKey: "api007-sa-pend" }),
    });
    assert.equal(ordPending.status, 201);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sa", body: JSON.stringify({ isOnline: true }) })).status, 403);
    assert.equal((await req(srv.url, "/api/couriers/me/agreement", { method: "POST", token: "tok-sa" })).status, 403);
    assert.equal((await req(srv.url, `/api/couriers/${courAId}/agreement`, { method: "POST", token: "tok-sa" })).status, 403);
    assert.equal((await req(srv.url, `/api/orders/${orderAId}/accept`, { method: "POST", token: "tok-sa" })).status, 403);
  });

  it("3. Admin RBAC, reject & suspend keep customer ordering alive, approved unlocks courier", async () => {
    // Non-admin blocked from admin endpoints
    assert.equal((await req(srv.url, "/api/admin/couriers/applications", { token: "tok-sa" })).status, 403);
    assert.equal((await req(srv.url, `/api/admin/couriers/${courAId}/review`, { method: "POST", token: "tok-sa", body: JSON.stringify({ decision: "approved", ageVerified: true }) })).status, 403);
    assert.equal((await req(srv.url, `/api/admin/couriers/${courAId}/suspend`, { method: "POST", token: "tok-sa", body: JSON.stringify({ reason: "hack" }) })).status, 403);
    assert.equal((await req(srv.url, `/api/admin/couriers/${courAId}/reinstate`, { method: "POST", token: "tok-sa" })).status, 403);

    // Admin lists applications (no raw DOB leaked)
    const apps = await req(srv.url, "/api/admin/couriers/applications", { token: "tok-admin" });
    assert.equal(apps.status, 200);
    for (const a of apps.body.applications as Array<Record<string, unknown>>) {
      assert.equal("date_of_birth" in a, false);
      assert.equal("dateOfBirth" in a, false);
    }

    // Admin rejects C -> capabilities.courierStatus='rejected', canDeliver=false, canOrder=true
    const rej = await req(srv.url, `/api/admin/couriers/${courCId}/review`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ decision: "rejected", note: "ID blurry" }),
    });
    assert.equal(rej.status, 200);
    assert.equal(rej.body.courierStatus, "rejected");

    // Rejected courier cannot be reviewed again (must re-apply to become pending) -> 409
    const revRej = await req(srv.url, `/api/admin/couriers/${courCId}/review`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ decision: "approved", ageVerified: true }),
    });
    assert.equal(revRej.status, 409);
    assert.equal(revRej.body.code, "INVALID_COURIER_STATUS");

    // P2-1: Cannot suspend or reinstate a rejected courier -> 409
    assert.equal(
      (await req(srv.url, `/api/admin/couriers/${courCId}/suspend`, { method: "POST", token: "tok-admin", body: JSON.stringify({ reason: "Invalid target", days: 7 }) })).status,
      409
    );
    assert.equal(
      (await req(srv.url, `/api/admin/couriers/${courCId}/reinstate`, { method: "POST", token: "tok-admin", body: JSON.stringify({ clearDebt: false }) })).status,
      409
    );

    const meC = await req(srv.url, "/api/auth/me", { token: "tok-sc" });
    assert.equal((meC.body.capabilities as Record<string, unknown>).courierStatus, "rejected");
    assert.equal((meC.body.capabilities as Record<string, unknown>).canOrder, true);
    assert.equal((meC.body.capabilities as Record<string, unknown>).canDeliver, false);
    // C places TWO delivery orders (neither A nor B owns them -> true race & max_batch_size tests!)
    const oc1 = await req(srv.url, "/api/orders", { method: "POST", token: "tok-sc", body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "student_delivery", idempotencyKey: "api007-sc-rej" }) });
    const oc2 = await req(srv.url, "/api/orders", { method: "POST", token: "tok-sc", body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "student_delivery", idempotencyKey: "api007-sc-rej2" }) });
    assert.equal(oc1.status, 201);
    assert.equal(oc2.status, 201);
    orderC1Id = String(oc1.body.id);
    orderC1Qr = String(oc1.body.pickupQrCode);
    orderC1Pin = String(oc1.body.deliveryPin);
    orderC2Id = String(oc2.body.id);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sc", body: JSON.stringify({ isOnline: true }) })).status, 403);

    // Admin approves A & B (both ageVerified=false AND omitted/undefined ageVerified must be rejected)
    assert.equal(
      (await req(srv.url, `/api/admin/couriers/${courAId}/review`, { method: "POST", token: "tok-admin", body: JSON.stringify({ decision: "approved", ageVerified: false }) })).status,
      400
    );
    assert.equal(
      (await req(srv.url, `/api/admin/couriers/${courAId}/review`, { method: "POST", token: "tok-admin", body: JSON.stringify({ decision: "approved" }) })).status,
      400
    );
    const stillPend = await pool.query<{ courier_status: string; age_verified_at: Date | null }>(
      `SELECT courier_status::text, age_verified_at FROM public.couriers WHERE id = $1`,
      [courAId]
    );
    assert.equal(stillPend.rows[0].courier_status, "pending");
    assert.equal(stillPend.rows[0].age_verified_at, null);
    assert.equal(
      (await req(srv.url, `/api/admin/couriers/${courAId}/review`, { method: "POST", token: "tok-admin", body: JSON.stringify({ decision: "approved", ageVerified: true, note: "Verified 21yo" }) })).status,
      200
    );
    assert.equal(
      (await req(srv.url, `/api/admin/couriers/${courBId}/review`, { method: "POST", token: "tok-admin", body: JSON.stringify({ decision: "approved", ageVerified: true }) })).status,
      200
    );
    // Already approved courier cannot be reviewed again -> 409
    const revAppr = await req(srv.url, `/api/admin/couriers/${courAId}/review`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ decision: "rejected", note: "too late" }),
    });
    assert.equal(revAppr.status, 409);
    assert.equal(revAppr.body.code, "INVALID_COURIER_STATUS");

    // Cannot go online before signing agreement -> 409
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sa", body: JSON.stringify({ isOnline: true }) })).status, 409);

    // P1-4: Rejected courier cannot sign; admin cannot sign on behalf of courier; cross-user & nonexistent UUID both return 403 (no oracle)
    assert.equal((await req(srv.url, "/api/couriers/me/agreement", { method: "POST", token: "tok-sc" })).status, 403);
    assert.equal((await req(srv.url, `/api/couriers/${courAId}/agreement`, { method: "POST", token: "tok-admin" })).status, 403);
    assert.equal((await req(srv.url, `/api/couriers/${courAId}/agreement`, { method: "POST", token: "tok-sb" })).status, 403);
    assert.equal((await req(srv.url, `/api/couriers/00000000-0000-4000-8000-000000009999/agreement`, { method: "POST", token: "tok-sb" })).status, 403);
    assert.equal((await req(srv.url, `/api/couriers/00000000-0000-4000-8000-000000009999/toggle`, { method: "POST", token: "tok-sb" })).status, 403);

    // Sign agreement via /me/agreement (A) & /:id/agreement (B), then go online
    assert.equal((await req(srv.url, "/api/couriers/me/agreement", { method: "POST", token: "tok-sa" })).status, 200);
    assert.equal((await req(srv.url, `/api/couriers/${courBId}/agreement`, { method: "POST", token: "tok-sb" })).status, 200);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sa", body: JSON.stringify({ isOnline: true }) })).status, 200);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sb", body: JSON.stringify({ isOnline: true }) })).status, 200);

    // Suspend B -> cannot go online or accept, BUT customer ordering STILL WORKS
    const susp = await req(srv.url, `/api/admin/couriers/${courBId}/suspend`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ reason: "Policy test", days: 7, debtUsd: 2.5 }),
    });
    assert.equal(susp.status, 200);
    assert.equal(susp.body.courierStatus, "suspended");

    const meBSusp = await req(srv.url, "/api/auth/me", { token: "tok-sb" });
    assert.equal((meBSusp.body.capabilities as Record<string, unknown>).courierStatus, "suspended");
    assert.equal((meBSusp.body.capabilities as Record<string, unknown>).canOrder, true);
    assert.equal((meBSusp.body.capabilities as Record<string, unknown>).canDeliver, false);

    // B can still place a delivery order as customer while suspended!
    const ob1 = await req(srv.url, "/api/orders", { method: "POST", token: "tok-sb", body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "student_delivery", idempotencyKey: "api007-sb-1" }) });
    assert.equal(ob1.status, 201);

    // Suspended courier CANNOT bypass /reinstate debt check via /review -> 409
    const revSusp = await req(srv.url, `/api/admin/couriers/${courBId}/review`, {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ decision: "approved", ageVerified: true }),
    });
    assert.equal(revSusp.status, 409);
    assert.equal(revSusp.body.code, "INVALID_COURIER_STATUS");

    // P2-1: Reinstate without clearing debt -> 409; clearDebt=true WITHOUT note -> 400; with note -> 200 + distinct courier_debt_waiver ledger entry
    assert.equal((await req(srv.url, `/api/admin/couriers/${courBId}/reinstate`, { method: "POST", token: "tok-admin", body: JSON.stringify({ clearDebt: false }) })).status, 409);
    assert.equal((await req(srv.url, `/api/admin/couriers/${courBId}/reinstate`, { method: "POST", token: "tok-admin", body: JSON.stringify({ clearDebt: true }) })).status, 400);
    assert.equal((await req(srv.url, `/api/admin/couriers/${courBId}/reinstate`, { method: "POST", token: "tok-admin", body: JSON.stringify({ clearDebt: true, note: "Resolved" }) })).status, 200);
    const waiverTx = await pool.query<{ tx_type: string; amount_usd: string }>(
      `SELECT tx_type, amount_usd::text FROM public.transactions WHERE user_id = $1 AND tx_type = 'courier_debt_waiver'`,
      [IDS.userStudB]
    );
    assert.equal(waiverTx.rows.length, 1);
    assert.equal(Number(waiverTx.rows[0].amount_usd), 2.5);
    // Cannot reinstate an already approved courier -> 409
    assert.equal((await req(srv.url, `/api/admin/couriers/${courBId}/reinstate`, { method: "POST", token: "tok-admin", body: JSON.stringify({ clearDebt: false }) })).status, 409);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sb", body: JSON.stringify({ isOnline: true }) })).status, 200);

    // P1-3: Even if status='approved', courier with unpaid debt is blocked on /available, /assigned, /voice/simulate & /api/state courier pools, while customer ordering still works
    await pool.query(`UPDATE public.couriers SET is_online = FALSE, courier_unpaid_debt = 1.75 WHERE id = $1`, [courBId]);
    assert.equal((await req(srv.url, "/api/orders/courier/available", { token: "tok-sb" })).status, 403);
    assert.equal((await req(srv.url, "/api/orders/courier/assigned", { token: "tok-sb" })).status, 403);
    assert.equal((await req(srv.url, "/api/voice/simulate", { method: "POST", token: "tok-sb", body: JSON.stringify({ role: "courier", prompt: "open orders" }) })).status, 403);
    const stLocked = await req(srv.url, "/api/state", { token: "tok-sb" });
    assert.equal(stLocked.status, 200);
    assert.equal((stLocked.body.availableDeliveryOrders as unknown[]).length, 0);
    assert.equal((stLocked.body.courierAssignedOrders as unknown[]).length, 0);
    assert.ok((stLocked.body.customerOrders as unknown[]).length >= 1);
    const ordWhileDebt = await req(srv.url, "/api/orders", { method: "POST", token: "tok-sb", body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "self_pickup", idempotencyKey: "api007-sb-debt-cust" }) });
    assert.equal(ordWhileDebt.status, 201);
    await pool.query(`UPDATE public.couriers SET courier_unpaid_debt = 0 WHERE id = $1`, [courBId]);
    assert.equal((await req(srv.url, "/api/couriers/me/online", { method: "POST", token: "tok-sb", body: JSON.stringify({ isOnline: true }) })).status, 200);
  });

  it("4. Self-delivery blocked, order separation, PII isolation, max_batch_size & parallel accept race", async () => {
    // Student A's own delivery order MUST NOT appear in A's available deliveries
    const availA = await req(srv.url, "/api/orders/courier/available", { token: "tok-sa" });
    assert.equal(availA.status, 200);
    const availIds = (availA.body.orders as Array<{ id: string; deliveryPin: string; studentName: string }>).map((o) => o.id);
    assert.equal(availIds.includes(orderAId), false);
    assert.equal(availIds.includes(orderC1Id), true);
    for (const o of availA.body.orders as Array<{ deliveryPin: string; pickupQrCode: string; studentName: string }>) {
      assert.equal(o.deliveryPin, "");
      assert.equal(o.pickupQrCode, "");
      assert.equal(o.studentName, "Verified Student");
    }

    // Self-delivery attempt -> 403 SELF_DELIVERY_FORBIDDEN
    const selfAcc = await req(srv.url, `/api/orders/${orderAId}/accept`, { method: "POST", token: "tok-sa" });
    assert.equal(selfAcc.status, 403);
    assert.equal(selfAcc.body.code, "SELF_DELIVERY_FORBIDDEN");

    // /api/state separates customerOrders vs courier pools & hides other couriers' PII
    const stA = await req(srv.url, "/api/state", { token: "tok-sa" });
    assert.equal(stA.status, 200);
    const custIds = (stA.body.customerOrders as Array<{ id: string }>).map((o) => o.id);
    assert.equal(custIds.includes(orderAId), true);
    assert.equal(custIds.includes(orderC1Id), false);
    assert.deepEqual((stA.body.orders as Array<{ id: string }>).map((o) => o.id), custIds);
    const anonState = await req(srv.url, "/api/state");
    for (const c of anonState.body.couriers as Array<Record<string, unknown>>) {
      assert.equal(c.name, "Campus Runner");
      assert.equal(c.totalEarningsUsd, 0);
      assert.equal(c.unpaidDebtUsd, 0);
      assert.equal(c.trustTier, 0);
      assert.equal(c.maxBatchSize, 0);
      assert.equal(c.ratingAvg, 0);
      assert.match(String(c.id), /^runner-[0-9a-f]{12}$/);
      assert.notEqual(c.id, courAId);
      assert.notEqual(c.id, courBId);
      assert.equal("date_of_birth" in c, false);
      assert.equal("dateOfBirth" in c, false);
    }

    // Parallel accept race on orderC1Id (owned by Student C): A and B race -> strictly [200, 409]
    const [rA, rB] = await Promise.all([
      req(srv.url, `/api/orders/${orderC1Id}/accept`, { method: "POST", token: "tok-sa" }),
      req(srv.url, `/api/orders/${orderC1Id}/accept`, { method: "POST", token: "tok-sb" }),
    ]);
    assert.deepEqual([rA.status, rB.status].sort(), [200, 409]);
    const winTok = rA.status === 200 ? "tok-sa" : "tok-sb";
    const loseTok = rA.status === 200 ? "tok-sb" : "tok-sa";

    // Loser cannot access winner's assigned order; winner hits max_batch_size (1) on orderC2Id
    assert.equal((await req(srv.url, `/api/orders/${orderC1Id}/pickup`, { method: "POST", token: loseTok, body: JSON.stringify({ qrCode: orderC1Qr }) })).status, 403);
    const overCap = await req(srv.url, `/api/orders/${orderC2Id}/accept`, { method: "POST", token: winTok });
    assert.equal(overCap.status, 409);
    assert.equal(overCap.body.code, "MAX_BATCH_SIZE_REACHED");

    // Dual-capability student courier completes QR pickup + PIN delivery
    const pk = await req(srv.url, `/api/orders/${orderC1Id}/pickup`, {
      method: "POST",
      token: winTok,
      body: JSON.stringify({ qrCode: orderC1Qr }),
    });
    assert.equal(pk.status, 200);
    assert.equal(pk.body.status, "picked_up");

    const del = await req(srv.url, `/api/orders/${orderC1Id}/deliver`, {
      method: "POST",
      token: winTok,
      body: JSON.stringify({ pin: orderC1Pin }),
    });
    assert.equal(del.status, 200);
    assert.equal(del.body.status, "delivered");

    // Audit trail contains full courier lifecycle events
    const logs = await pool.query<{ action: string }>(
      `SELECT DISTINCT action FROM public.audit_logs
       WHERE action IN (
         'COURIER_APPLICATION_SUBMITTED',
         'COURIER_APPLICATION_REVIEWED',
         'COURIER_SUSPENDED',
         'COURIER_REINSTATED',
         'COURIER_ORDER_ACCEPTED'
       )`
    );
    assert.equal(logs.rows.length, 5);
  });

  it("5. P2-3: Admin API key UUID guard on /api/couriers/me & /ws/dashboard revocation on deactivation/role change", async () => {
    // x-admin-api-key has non-UUID authUserId ("server-admin-key") -> must return 200, never 400 (22P02)
    const adminMe = await req(srv.url, "/api/couriers/me", {
      headers: { "x-admin-api-key": "test-p23-admin-key" },
    });
    assert.equal(adminMe.status, 200);
    assert.equal(adminMe.body.status, "not_applied");
    assert.equal(adminMe.body.courier, null);

    const openWsAndAwaitFirst = (token: string) =>
      new Promise<WebSocket>((resolve, reject) => {
        const ws = new WebSocket(`${srv.wsUrl}/ws/dashboard`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        ws.once("message", () => resolve(ws));
        ws.once("error", reject);
      });

    // 1) Deactivated user's active dashboard WS is closed with 4003 on next broadcast
    const wsDeact = await openWsAndAwaitFirst("tok-sc");
    let extraMsgDeact = 0;
    wsDeact.on("message", () => { extraMsgDeact += 1; });
    const closeDeact = new Promise<number>((resolve) => wsDeact.once("close", (code) => resolve(code)));
    await pool.query(`UPDATE public.users SET is_active = FALSE WHERE id = $1`, [IDS.userStudC]);
    srv.broadcastState();
    assert.equal(await closeDeact, 4003);
    assert.equal(extraMsgDeact, 0);
    await pool.query(`UPDATE public.users SET is_active = TRUE WHERE id = $1`, [IDS.userStudC]);

    // 2) Role-changed user's active dashboard WS is closed with 4003 on next broadcast
    const wsRole = await openWsAndAwaitFirst("tok-sc");
    let extraMsgRole = 0;
    wsRole.on("message", () => { extraMsgRole += 1; });
    const closeRole = new Promise<number>((resolve) => wsRole.once("close", (code) => resolve(code)));
    await pool.query(`UPDATE public.users SET role = 'restaurant'::public.user_role WHERE id = $1`, [IDS.userStudC]);
    srv.broadcastState();
    assert.equal(await closeRole, 4003);
    assert.equal(extraMsgRole, 0);
    await pool.query(`UPDATE public.users SET role = 'student'::public.user_role WHERE id = $1`, [IDS.userStudC]);
  });

  it("6. P2-4: Same-courier parallel max_batch_size=1 race returns [200, 409] & per-route rate limit enforces 429", async () => {
    // Create two fresh delivery orders by Student C
    const rOrd1 = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-sc",
      body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "student_delivery", idempotencyKey: "api007-p24-race-1" }),
    });
    const rOrd2 = await req(srv.url, "/api/orders", {
      method: "POST",
      token: "tok-sc",
      body: JSON.stringify({ batchId, quantity: 1, fulfillmentMode: "student_delivery", idempotencyKey: "api007-p24-race-2" }),
    });
    assert.equal(rOrd1.status, 201);
    assert.equal(rOrd2.status, 201);
    const race1Id = String(rOrd1.body.id);
    const race2Id = String(rOrd2.body.id);

    // Ensure Courier A (max_batch_size = 1) has 0 active deliveries and is online
    await pool.query(`UPDATE public.orders SET status = 'delivered' WHERE courier_id = $1 AND status IN ('courier_assigned', 'picked_up')`, [courAId]);

    // Same courier fires two concurrent accepts on two different orders -> strictly [200, 409] (MAX_BATCH_SIZE_REACHED)
    const [p1, p2] = await Promise.all([
      req(srv.url, `/api/orders/${race1Id}/accept`, { method: "POST", token: "tok-sa" }),
      req(srv.url, `/api/orders/${race2Id}/accept`, { method: "POST", token: "tok-sa" }),
    ]);
    assert.deepEqual([p1.status, p2.status].sort(), [200, 409]);
    const loser = p1.status === 409 ? p1 : p2;
    assert.equal(loser.body.code, "MAX_BATCH_SIZE_REACHED");

    const activeCnt = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.orders WHERE courier_id = $1 AND status IN ('courier_assigned', 'picked_up')`,
      [courAId]
    );
    assert.equal(Number(activeCnt.rows[0].cnt), 1);

    // Per-route user rate limit on POST /api/couriers/apply (max 10 / 15m) -> 11th request returns 429
    const { server: rlServer } = createApp({
      disableRateLimit: false,
      tokenVerifier: async (t) => ACTORS[t] ?? null,
    });
    await new Promise<void>((resolve) => rlServer.listen(0, "127.0.0.1", () => resolve()));
    const rlPort = (rlServer.address() as AddressInfo).port;
    const rlUrl = `http://127.0.0.1:${rlPort}`;
    try {
      let saw429 = false;
      for (let i = 0; i < 11; i++) {
        const res = await req(rlUrl, "/api/couriers/apply", {
          method: "POST",
          token: "tok-sa",
          body: JSON.stringify({ dateOfBirth: dobYearsAgo(21), legalEligibilityDeclared: true }),
        });
        if (i < 10) assert.notEqual(res.status, 429);
        if (res.status === 429) saw429 = true;
      }
      assert.equal(saw429, true);
    } finally {
      await new Promise<void>((resolve, reject) => rlServer.close((e) => (e ? reject(e) : resolve())));
    }
  });
});
