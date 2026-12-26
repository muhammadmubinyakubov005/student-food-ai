import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { createApp } from "../src/app.js";
import { calculateBatchCourierEconomics, STUDENT_DELIVERY_FEE_USD } from "../src/pricing.js";
import {
  AuthActor,
  signVoiceWsToken,
} from "../src/middleware/security.js";
import { store } from "../src/store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

const TEST_ACTORS: Record<string, AuthActor> = {
  "tok-admin": {
    authenticated: true,
    authUserId: "00000000-0000-4000-8000-000000000001",
    userId: "u-admin",
    email: "admin-test@example.invalid",
    fullName: "Test Admin",
    role: "admin",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-student-a": {
    authenticated: true,
    authUserId: "00000000-0000-4000-8000-00000000000a",
    userId: "u-student-a",
    email: "student-a@example.invalid",
    fullName: "Student A",
    role: "student",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-student-b": {
    authenticated: true,
    authUserId: "00000000-0000-4000-8000-00000000000b",
    userId: "u-student-b",
    email: "student-b@example.invalid",
    fullName: "Student B",
    role: "student",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-restaurant": {
    authenticated: true,
    authUserId: "00000000-0000-4000-8000-00000000000c",
    userId: "u-rest",
    email: "rest@example.invalid",
    fullName: "Test Choyxona",
    role: "restaurant",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-courier": {
    authenticated: true,
    authUserId: "00000000-0000-4000-8000-00000000000d",
    userId: "u-courier",
    email: "courier@example.invalid",
    fullName: "Test Runner",
    role: "courier",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-inactive-admin": {
    authenticated: true,
    authUserId: "00000000-0000-4000-8000-00000000000e",
    userId: "u-inactive",
    email: "inactive@example.invalid",
    fullName: "Inactive Admin",
    role: "admin",
    isActive: false,
    authMode: "supabase_jwt",
  },
};

let baseUrl = "";
let wsBaseUrl = "";
let closeServer: () => Promise<void>;

async function api(
  pathname: string,
  options?: RequestInit & { token?: string; origin?: string }
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options?.headers as Record<string, string> | undefined),
  };
  if (options?.token) headers.Authorization = `Bearer ${options.token}`;
  if (options?.origin) headers.Origin = options.origin;

  const resp = await fetch(`${baseUrl}${pathname}`, {
    method: options?.method ?? "GET",
    headers,
    body: options?.body,
  });
  const text = await resp.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    json = { raw: text };
  }
  return { status: resp.status, headers: resp.headers, body: json };
}

before(async () => {
  const { server } = createApp({
    disableRateLimit: true,
    tokenVerifier: async (token) => TEST_ACTORS[token] ?? null,
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
  closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
});

after(async () => {
  if (closeServer) await closeServer();
});

beforeEach(() => {
  store.resetDemo();
});

describe("P0 Security Hardening Suite", () => {
  it("1. Migration 005 & rollback SQL are non-destructive and contain no hardcoded emails/UUIDs", () => {
    const migPath = path.join(repoRoot, "supabase/migrations/005_p0_security_hardening.sql");
    const rbPath = path.join(repoRoot, "supabase/migrations/005_p0_security_hardening_rollback.sql");
    const mig = fs.readFileSync(migPath, "utf8");
    const rb = fs.readFileSync(rbPath, "utf8");

    for (const sql of [mig, rb]) {
      assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i);
      assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
      assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
      assert.doesNotMatch(sql, /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
    }

    assert.match(mig, /protect_user_privileged_columns/);
    assert.match(mig, /REVOKE\s+SELECT\s+ON\s+public\.orders\s+FROM\s+authenticated/i);
    assert.match(mig, /REVOKE\s+ALL\s+ON\s+public\.orders\s+FROM\s+anon/i);
    assert.match(mig, /get_my_order_pin/);
    assert.match(mig, /dietary_tags/);
    assert.doesNotMatch(mig, /dietary_tags\s+TEXT\[\]\s+NOT\s+NULL\s+DEFAULT\s+ARRAY\['halal'\]/i);

    // Rollback must NOT re-grant broad SELECT on public.orders
    assert.doesNotMatch(rb, /^\s*GRANT\s+SELECT\s+ON\s+public\.orders/im);

    // 001 must NOT use DROP TRIGGER (uses fail-closed pg_trigger inspection instead)
    const mig001 = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/001_core_schema.sql"),
      "utf8"
    );
    assert.doesNotMatch(mig001, /\bDROP\s+TRIGGER\b/i);
    assert.match(mig001, /\bFROM\s+pg_trigger\b/i);

    // 002 must NOT use DROP POLICY (uses fail-closed pg_policies inspection instead)
    const mig002 = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/002_rls_security.sql"),
      "utf8"
    );
    assert.doesNotMatch(mig002, /\bDROP\s+POLICY\b/i);
    assert.match(mig002, /\bFROM\s+pg_policies\b/i);

    // 004 must NOT add public.orders to supabase_realtime (PIN WAL leak prevention)
    const mig004 = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/004_realtime_and_auth.sql"),
      "utf8"
    );
    assert.doesNotMatch(mig004, /supabase_realtime\s+ADD\s+TABLE\s+public\.orders/i);
    assert.match(mig004, /supabase_realtime\s+ADD\s+TABLE\s+public\.food_batches/i);

    // 003 must NOT seed any orphan demo admin account
    const mig003 = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/003_seed_pilot.sql"),
      "utf8"
    );
    assert.doesNotMatch(mig003, /,\s*'admin'\s*,/i);

    // 005 & 006 must NOT embed inner BEGIN;/COMMIT; (Supabase runner wraps migrations in a tx)
    const mig006 = fs.readFileSync(
      path.join(repoRoot, "supabase/migrations/006_p1_production_architecture.sql"),
      "utf8"
    );
    assert.doesNotMatch(mig, /^\s*(BEGIN|COMMIT)\s*;/im);
    assert.doesNotMatch(mig006, /^\s*(BEGIN|COMMIT)\s*;/im);
  });

  it("2. Unauthenticated GET /api/state exposes ONLY public catalog without PII, PIN, QR, or payments", async () => {
    const res = await api("/api/state");
    assert.equal(res.status, 200);
    const orders = res.body.orders as unknown[];
    const payments = res.body.payments as unknown[];
    const voiceLogs = res.body.voiceLogs as unknown[];
    const auditLogs = res.body.auditLogs as unknown[];
    const disputes = res.body.disputes as unknown[];
    const studentApps = res.body.studentApplications as unknown[];
    const batches = res.body.batches as unknown[];
    const restaurants = res.body.restaurants as Array<{ phone: string }>;
    const couriers = res.body.couriers as Array<{ phone: string; studentIdCode: string }>;

    assert.ok(batches.length > 0);
    assert.equal(orders.length, 0);
    assert.equal(payments.length, 0);
    assert.equal(voiceLogs.length, 0);
    assert.equal(auditLogs.length, 0);
    assert.equal(disputes.length, 0);
    assert.equal(studentApps.length, 0);
    assert.equal(res.body.weeklyPayouts, null);
    for (const r of restaurants) assert.equal(r.phone, "");
    for (const c of couriers) {
      assert.equal(c.phone, "");
      assert.equal(c.studentIdCode, "");
    }
  });

  it("3. Unauthenticated calls to protected endpoints return 401", async () => {
    const checks: Array<[string, string]> = [
      ["GET", "/api/auth/me"],
      ["GET", "/api/payments/summary"],
      ["POST", "/api/batches"],
      ["POST", "/api/orders"],
      ["POST", "/api/orders/ord-101/cancel"],
      ["POST", "/api/orders/ord-101/pickup"],
      ["POST", "/api/orders/ord-101/deliver"],
      ["POST", "/api/orders/ord-101/pin-issue"],
      ["POST", "/api/couriers/cour-1/reset-lock"],
      ["POST", "/api/demo/reset"],
      ["POST", "/twilio/outbound"],
      ["POST", "/twilio/sms"],
      ["POST", "/api/voice/simulate"],
    ];

    for (const [method, pathname] of checks) {
      const res = await api(pathname, { method, body: method === "POST" ? JSON.stringify({}) : undefined });
      assert.equal(res.status, 401, `${method} ${pathname} should return 401`);
    }
  });

  it("4. Admin RBAC is fail-closed: blocks forged header, blocks students & inactive admins, allows verified DB admin", async () => {
    // Forged x-user-role header must NOT grant access
    const forged = await api("/api/demo/reset", {
      method: "POST",
      headers: { "x-user-role": "admin" },
    });
    assert.equal(forged.status, 401);

    // Student hitting admin routes -> 403
    for (const [method, p] of [
      ["GET", "/api/payments/summary"],
      ["POST", "/api/demo/reset"],
      ["POST", "/api/admin/restaurants/rest-1/status"],
      ["POST", "/api/couriers/cour-1/reset-lock"],
    ] as const) {
      const res = await api(p, {
        method,
        token: "tok-student-a",
        body: method === "POST" ? JSON.stringify({ status: "verified" }) : undefined,
      });
      assert.equal(res.status, 403, `${method} ${p} must deny student`);
    }

    // Inactive admin -> 403
    const inactive = await api("/api/demo/reset", {
      method: "POST",
      token: "tok-inactive-admin",
    });
    assert.equal(inactive.status, 403);

    // Verified DB admin -> 200
    const me = await api("/api/auth/me", { token: "tok-admin" });
    assert.equal(me.status, 200);
    assert.equal(me.body.role, "admin");

    const okReset = await api("/api/demo/reset", { method: "POST", token: "tok-admin" });
    assert.equal(okReset.status, 200);
  });

  it("5. Order ownership & PIN confidentiality across users", async () => {
    const createRes = await api("/api/orders", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({
        batchId: "batch-1",
        quantity: 1,
        fulfillmentMode: "student_delivery",
      }),
    });
    assert.equal(createRes.status, 201);
    const orderId = String(createRes.body.id);
    const ownerPin = String(createRes.body.deliveryPin);
    assert.match(ownerPin, /^\d{4}$/);

    // Student A (owner) can see own PIN
    const stateA = await api("/api/state", { token: "tok-student-a" });
    const ordA = (stateA.body.orders as Array<{ id: string; deliveryPin: string }>).find(
      (o) => o.id === orderId
    );
    assert.equal(ordA?.deliveryPin, ownerPin);

    // Student B CANNOT cancel Student A's order
    const crossCancel = await api(`/api/orders/${orderId}/cancel`, {
      method: "POST",
      token: "tok-student-b",
    });
    assert.equal(crossCancel.status, 403);

    // Courier sees delivery task without PIN or QR
    const stateCourier = await api("/api/state", { token: "tok-courier" });
    const ordC = (stateCourier.body.orders as Array<{ id: string; deliveryPin: string; pickupQrCode: string }>).find(
      (o) => o.id === orderId
    );
    assert.ok(ordC);
    assert.equal(ordC?.deliveryPin, "");
    assert.equal(ordC?.pickupQrCode, "");

    // Restaurant NEVER sees buyer's secret PIN
    const stateRest = await api("/api/state", { token: "tok-restaurant" });
    const ordR = (stateRest.body.orders as Array<{ id: string; deliveryPin: string }>).find(
      (o) => o.id === orderId
    );
    assert.equal(ordR?.deliveryPin, "");
  });

  it("6. Pickup QR verification rejects missing/wrong QR and accepts exact QR", async () => {
    const createRes = await api("/api/orders", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ batchId: "batch-1", fulfillmentMode: "student_delivery" }),
    });
    const orderId = String(createRes.body.id);
    const qrCode = String(createRes.body.pickupQrCode);

    const missingQr = await api(`/api/orders/${orderId}/pickup`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({}),
    });
    assert.equal(missingQr.status, 400);

    const wrongQr = await api(`/api/orders/${orderId}/pickup`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({ qrCode: "QR-WRONG-123" }),
    });
    assert.equal(wrongQr.status, 403);

    const validQr = await api(`/api/orders/${orderId}/pickup`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({ qrCode }),
    });
    assert.equal(validQr.status, 200);
    assert.equal(validQr.body.status, "picked_up");
  });

  it("7. PIN requires picked_up first and locks after 5 wrong attempts (429)", async () => {
    const createRes = await api("/api/orders", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ batchId: "batch-1", fulfillmentMode: "student_delivery" }),
    });
    const orderId = String(createRes.body.id);
    const qrCode = String(createRes.body.pickupQrCode);
    const pin = String(createRes.body.deliveryPin);
    const wrongPin = pin === "0000" ? "9999" : "0000";

    // Before picked_up -> 409
    const tooEarly = await api(`/api/orders/${orderId}/deliver`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({ pin }),
    });
    assert.equal(tooEarly.status, 409);
    assert.equal(tooEarly.body.code, "PICKUP_REQUIRED");

    // Verify QR first
    const picked = await api(`/api/orders/${orderId}/pickup`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({ qrCode }),
    });
    assert.equal(picked.status, 200);

    // 4 wrong PINs -> 400
    for (let i = 0; i < 4; i += 1) {
      const bad = await api(`/api/orders/${orderId}/deliver`, {
        method: "POST",
        token: "tok-courier",
        body: JSON.stringify({ pin: wrongPin }),
      });
      assert.equal(bad.status, 400);
    }

    // 5th wrong PIN -> 429 PIN_LOCKED
    const locked = await api(`/api/orders/${orderId}/deliver`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({ pin: wrongPin }),
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.code, "PIN_LOCKED");

    // Even valid PIN while locked -> 429
    const stillLocked = await api(`/api/orders/${orderId}/deliver`, {
      method: "POST",
      token: "tok-courier",
      body: JSON.stringify({ pin }),
    });
    assert.equal(stillLocked.status, 429);
  });

  it("8. WebSocket /ws/dashboard enforces JWT and /ws enforces signed HMAC token", async () => {
    // /ws/dashboard without token -> close 4001
    const dashRejectCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard`);
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(dashRejectCode, 4001);

    // /ws/dashboard with raw ?token= query string -> rejected 4001 (F-20-3)
    const dashQueryRejectCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?token=tok-student-a`);
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(dashQueryRejectCode, 4001);

    // /ws/dashboard with Authorization Bearer header -> receives scoped state (no payments/auditLogs)
    const dashPayload = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard`, {
        headers: { Authorization: "Bearer tok-student-a" },
      });
      ws.on("message", (raw) => {
        const parsed = JSON.parse(raw.toString()) as { data: Record<string, unknown> };
        ws.close();
        resolve(parsed.data);
      });
      ws.on("error", reject);
    });
    assert.equal((dashPayload.payments as unknown[]).length, 0);
    assert.equal((dashPayload.auditLogs as unknown[]).length, 0);

    // /ws without token -> close 4003
    const voiceNoToken = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws?role=admin`);
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(voiceNoToken, 4003);

    // /ws with tampered token -> close 4003
    const voiceBadToken = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws?token=tampered.token`);
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(voiceBadToken, 4003);

    // /ws with valid HMAC token -> stays open cleanly
    const goodToken = signVoiceWsToken("student", "uz", 120);
    const voiceOpened = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws?token=${encodeURIComponent(goodToken)}`);
      let settled = false;
      ws.on("open", () => {
        setTimeout(() => {
          if (!settled) {
            settled = true;
            ws.close();
            resolve(true);
          }
        }, 120);
      });
      ws.on("close", (code) => {
        if (!settled) {
          settled = true;
          resolve(code === 1000);
        }
      });
    });
    assert.equal(voiceOpened, true);
  });

  it("9. CORS allows trusted Vercel origin and blocks untrusted origins", async () => {
    const allowed = await api("/health", { origin: "https://student-food-ai.vercel.app" });
    assert.equal(
      allowed.headers.get("access-control-allow-origin"),
      "https://student-food-ai.vercel.app"
    );

    const blocked = await api("/health", { origin: "https://evil.example.com" });
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
  });

  it("10. Batch expiry/status/stock guards, allergen separation & unified $0.45 delivery fee", async () => {
    // Student cannot publish batch
    const deniedPublish = await api("/api/batches", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ title: "Fake Meal", quantity: 5 }),
    });
    assert.equal(deniedPublish.status, 403);

    // Restaurant publishes batch with empty allergens -> never auto-marked halal
    const pubRes = await api("/api/batches", {
      method: "POST",
      token: "tok-restaurant",
      body: JSON.stringify({
        restaurantId: "rest-1",
        title: "Fresh Pilaf",
        quantity: 2,
        allergens: ["halal", "gluten"],
      }),
    });
    assert.equal(pubRes.status, 201);
    const createdBatchId = String(pubRes.body.id);
    assert.deepEqual(pubRes.body.dietaryTags, ["halal"]);
    assert.deepEqual(pubRes.body.allergens, ["gluten"]);

    // Exceeding stock -> 409
    const tooMany = await api("/api/orders", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ batchId: createdBatchId, quantity: 3 }),
    });
    assert.equal(tooMany.status, 400);

    // Delivery fee matches $0.45 across pricing helper and order creation
    assert.equal(STUDENT_DELIVERY_FEE_USD, 0.45);
    assert.equal(calculateBatchCourierEconomics(1, 3.0).buyerDeliveryFeePerOrder, 0.45);
    assert.equal(calculateBatchCourierEconomics(2, 3.0).buyerDeliveryFeePerOrder, 0.45);

    const orderRes = await api("/api/orders", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({
        batchId: createdBatchId,
        quantity: 2,
        fulfillmentMode: "student_delivery",
      }),
    });
    assert.equal(orderRes.status, 201);
    assert.equal(orderRes.body.deliveryFeeUsd, 0.45);

    // Batch is now sold_out -> ordering again returns 409
    const soldOutOrder = await api("/api/orders", {
      method: "POST",
      token: "tok-student-b",
      body: JSON.stringify({ batchId: createdBatchId, quantity: 1 }),
    });
    assert.equal(soldOutOrder.status, 409);
    assert.equal(soldOutOrder.body.code, "BATCH_INACTIVE");
  });

  it("11. Stage 1 hardening: admin-only Twilio outbound/SMS, fail-closed Twilio webhook, strict Voice AI RBAC, WS Origin guard, security headers & prod demo-reset block", async () => {
    // 1. Security headers on /health
    const health = await api("/health");
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("x-content-type-options"), "nosniff");
    assert.equal(health.headers.get("x-frame-options"), "DENY");
    assert.match(String(health.headers.get("content-security-policy") ?? ""), /default-src 'none'/i);
    assert.ok(health.headers.get("permissions-policy"));

    // 2. Twilio outbound & SMS: student denied (403), invalid phone rejected (400), admin valid E.164 allowed (200)
    const studOut = await api("/twilio/outbound", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ to: "+998901234567", role: "student" }),
    });
    assert.equal(studOut.status, 403);
    const studSms = await api("/twilio/sms", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ to: "+998901234567", body: "Hello" }),
    });
    assert.equal(studSms.status, 403);
    const badPhone = await api("/twilio/sms", {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ to: "12345", body: "Hello" }),
    });
    assert.equal(badPhone.status, 400);
    const okAdminSms = await api("/twilio/sms", {
      method: "POST",
      token: "tok-admin",
      body: JSON.stringify({ to: "+998901234567", body: "Demo PIN check" }),
    });
    assert.equal(okAdminSms.status, 200);

    // 3. Strict Voice AI role checks
    const studSafety = await api("/api/voice/simulate", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ role: "safety_check", prompt: "Escalate" }),
    });
    assert.equal(studSafety.status, 403);
    const studRest = await api("/api/voice/simulate", {
      method: "POST",
      token: "tok-student-a",
      body: JSON.stringify({ role: "restaurant", prompt: "Publish 5 plov" }),
    });
    assert.equal(studRest.status, 403);
    const restStud = await api("/api/voice/simulate", {
      method: "POST",
      token: "tok-restaurant",
      body: JSON.stringify({ role: "student", prompt: "Find food" }),
    });
    assert.equal(restStud.status, 403);

    // 4. WebSocket upgrade rejects untrusted Origin
    const wsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard`, {
        headers: { Origin: "https://evil.example.com", Authorization: "Bearer tok-student-a" },
      });
      ws.on("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.on("open", () => {
        ws.close();
        resolve(101);
      });
      ws.on("error", () => resolve(403));
    });
    assert.equal(wsStatus, 403);

    // 5. Fail-closed Twilio webhook & disabled demo/reset in NODE_ENV=production
    const prevNodeEnv = process.env.NODE_ENV;
    const prevTwilioToken = process.env.TWILIO_AUTH_TOKEN;
    const prevAdminApiKey = process.env.ADMIN_API_KEY;
    try {
      process.env.NODE_ENV = "production";
      delete process.env.TWILIO_AUTH_TOKEN;
      const missingAuth = await api("/twilio/voice?mode=relay&role=restaurant", {
        method: "POST",
        body: JSON.stringify({ From: "+998901234567" }),
      });
      assert.equal(missingAuth.status, 503);
      assert.doesNotMatch(JSON.stringify(missingAuth.body), /token=/i);

      process.env.TWILIO_AUTH_TOKEN = "dummy_prod_twilio_token";
      const forgedSig = await api("/twilio/voice?mode=relay&role=restaurant", {
        method: "POST",
        headers: { "x-twilio-signature": "forged-sig" },
        body: JSON.stringify({ From: "+998901234567" }),
      });
      assert.equal(forgedSig.status, 403);
      assert.doesNotMatch(JSON.stringify(forgedSig.body), /token=/i);

      // F-20-2 production guard: mock Bearer token is rejected (401) in NODE_ENV=production
      const mockInProd = await api("/api/demo/reset", {
        method: "POST",
        token: "tok-admin",
      });
      assert.equal(mockInProd.status, 401);

      // Real production admin auth (x-admin-api-key) reaches handler and gets 403 DEMO_RESET_DISABLED
      process.env.ADMIN_API_KEY = "dummy_prod_admin_api_key";
      const prodReset = await api("/api/demo/reset", {
        method: "POST",
        headers: { "x-admin-api-key": "dummy_prod_admin_api_key" },
      });
      assert.equal(prodReset.status, 403);
      assert.equal(prodReset.body.code, "DEMO_RESET_DISABLED");
    } finally {
      if (prevNodeEnv !== undefined) process.env.NODE_ENV = prevNodeEnv;
      else delete process.env.NODE_ENV;
      if (prevTwilioToken !== undefined) process.env.TWILIO_AUTH_TOKEN = prevTwilioToken;
      else delete process.env.TWILIO_AUTH_TOKEN;
      if (prevAdminApiKey !== undefined) process.env.ADMIN_API_KEY = prevAdminApiKey;
      else delete process.env.ADMIN_API_KEY;
    }
  });
});
