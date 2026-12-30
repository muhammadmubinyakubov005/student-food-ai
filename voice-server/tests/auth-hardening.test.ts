import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import type { Pool } from "pg";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import { setDbPoolForTest } from "../src/db/pool.js";
import { getSupabaseAdmin } from "../src/supabaseClient.js";
import {
  AuthActor,
  AuthProviderUnavailableError,
  clearDashboardWsTicketsForTest,
  DASHBOARD_WS_TICKET_TTL_MS,
  issueDashboardWsTicket,
  MAX_DASHBOARD_WS_TICKETS,
  setTokenVerifierForTest,
  verifySupabaseJwt,
  WsTicketCapacityError,
} from "../src/middleware/security.js";
import {
  buildAdminHeaders,
  extractSafeSupabaseError,
} from "./staging-jwt-e2e.test.js";

const MOCK_ACTORS: Record<string, AuthActor> = {
  "tok-student": {
    authenticated: true,
    authUserId: "11111111-1111-4111-8111-111111111111",
    userId: "21111111-1111-4111-8111-111111111111",
    email: "student@shavq.invalid",
    fullName: "Test Student",
    role: "student",
    isActive: true,
    authMode: "supabase_jwt",
  },
  "tok-admin": {
    authenticated: true,
    authUserId: "11111111-1111-4111-8111-111111111199",
    userId: "21111111-1111-4111-8111-111111111199",
    email: "admin@shavq.invalid",
    fullName: "Test Admin",
    role: "admin",
    isActive: true,
    authMode: "supabase_jwt",
  },
};

describe("TASK 021 — Backend Auth Hardening (F-20-1, F-20-2, F-20-3)", () => {
  let baseUrl = "";
  let wsBaseUrl = "";
  let closeApp: () => Promise<void>;

  before(async () => {
    const { server } = createApp({
      disableRateLimit: true,
      tokenVerifier: async (t) => MOCK_ACTORS[t] ?? null,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsBaseUrl = `ws://127.0.0.1:${addr.port}`;
    closeApp = () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  after(async () => {
    setTokenVerifierForTest(null);
    if (closeApp) await closeApp();
  });

  it("1–4. F-20-1: Auth fetch timeout & provider 503 fail-closed vs invalid token 401", async () => {
    let stubMode: "hang" | "503" | "401" | "ok" = "401";
    const stubAuth = http.createServer((req, res) => {
      if (req.url !== "/auth/v1/user") {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (stubMode === "hang") {
        // Intentionally never responds to verify AbortController timeout
        return;
      }
      if (stubMode === "503") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "service unavailable" }));
        return;
      }
      if (stubMode === "401") {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "invalid jwt" }));
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", email: "s@shavq.invalid" }));
    });
    await new Promise<void>((resolve) => stubAuth.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (stubAuth.address() as AddressInfo).port;

    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    try {
      process.env.SUPABASE_URL = `http://127.0.0.1:${stubPort}`;
      process.env.SUPABASE_PUBLISHABLE_KEY = "test-anon-key";

      // 1) Invalid token (401) -> verifySupabaseJwt returns null (never throws 503)
      stubMode = "401";
      assert.equal(await verifySupabaseJwt("bad-token", 100), null);

      // 2) Auth provider 503 -> throws AuthProviderUnavailableError (fail-closed)
      stubMode = "503";
      await assert.rejects(() => verifySupabaseJwt("any-token", 200), AuthProviderUnavailableError);

      // 3) Hanging Auth provider -> aborts after timeout and throws AuthProviderUnavailableError
      stubMode = "hang";
      const t0 = Date.now();
      await assert.rejects(() => verifySupabaseJwt("any-token", 80), AuthProviderUnavailableError);
      assert.ok(Date.now() - t0 < 1500, "Timeout must abort promptly");

      // 4) Protected HTTP endpoint returns 503 (never 200 / never ANON_ACTOR bypass) on AuthProviderUnavailableError
      setTokenVerifierForTest(async () => {
        throw new AuthProviderUnavailableError("Auth timed out");
      });
      const r503 = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer some-token" },
      });
      assert.equal(r503.status, 503);
      const r503Body = (await r503.json()) as { code?: string };
      assert.equal(r503Body.code, "AUTH_PROVIDER_UNAVAILABLE");

      // Invalid token returns 401
      setTokenVerifierForTest(async (t) => MOCK_ACTORS[t] ?? null);
      const r401 = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer invalid-token" },
      });
      assert.equal(r401.status, 401);
    } finally {
      setTokenVerifierForTest(async (t) => MOCK_ACTORS[t] ?? null);
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
      else process.env.SUPABASE_PUBLISHABLE_KEY = prevKey;
      stubAuth.closeAllConnections?.();
      await new Promise<void>((resolve) => stubAuth.close(() => resolve()));
    }
  });

  it("5–6. F-20-2: setTokenVerifierForTest() blocked in NODE_ENV=production; works in test env", () => {
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      assert.throws(
        () => setTokenVerifierForTest(async () => MOCK_ACTORS["tok-admin"]),
        /strictly forbidden in production/i
      );
      // Resetting back to null (real verifier) is always allowed
      setTokenVerifierForTest(null);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      setTokenVerifierForTest(async (t) => MOCK_ACTORS[t] ?? null);
    }
  });

  it("7–10. F-20-3: WS rejects ?token= JWT query, accepts Authorization header & single-use ticket (no replay), keeps RBAC intact", async () => {
    // 7) Raw JWT in query string ?token=... MUST be rejected with 4001
    const queryRejectCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?token=tok-student`);
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(queryRejectCode, 4001);

    // 8a) Valid Authorization Bearer header succeeds
    const headerMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard`, {
        headers: { Authorization: "Bearer tok-student" },
      });
      ws.once("message", (raw) => {
        ws.close();
        resolve(JSON.parse(raw.toString()) as Record<string, unknown>);
      });
      ws.once("error", reject);
    });
    assert.equal(headerMsg.type, "state_update");

    // 8b) Single-use opaque WS ticket via POST /api/auth/ws-ticket succeeds ONCE and replay fails (4001)
    const ticketResp = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
      method: "POST",
      headers: { Authorization: "Bearer tok-student" },
    });
    assert.equal(ticketResp.status, 201);
    const { ticket, expiresInSeconds } = (await ticketResp.json()) as {
      ticket: string;
      expiresInSeconds: number;
    };
    assert.ok(ticket && ticket.length >= 24);
    assert.equal(ticket.includes("."), false, "Opaque ticket must not be a JWT");
    assert.ok(expiresInSeconds > 0 && expiresInSeconds <= 60);

    const ticketMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(ticket)}`);
      ws.once("message", (raw) => {
        ws.close();
        resolve(JSON.parse(raw.toString()) as Record<string, unknown>);
      });
      ws.once("error", reject);
    });
    assert.equal(ticketMsg.type, "state_update");

    // Replay of the exact same ticket MUST fail with 4001
    const replayCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(ticket)}`);
      ws.on("close", (code) => resolve(code));
    });
    assert.equal(replayCode, 4001);

    // 10) Admin vs student RBAC remains intact
    const studAdmin = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Authorization: "Bearer tok-student" },
    });
    assert.equal(studAdmin.status, 403);
    const admOk = await fetch(`${baseUrl}/api/admin/audit-logs`, {
      headers: { Authorization: "Bearer tok-admin" },
    });
    assert.equal(admOk.status, 200);
  });

  it("11. F-22-1 & F-22-2 & F-22-3: 429, network error, JSON body timeout, ticket expiry, parallel replay, capacity cap, dual credentials & log secrecy", async () => {
    let stubMode: "429" | "body_hang" = "429";
    const stubAuth = http.createServer((req, res) => {
      if (req.url !== "/auth/v1/user") {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (stubMode === "429") {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      // Send 200 JSON headers then stall mid-body to trigger body-read AbortController timeout
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"id":');
    });
    await new Promise<void>((resolve) => stubAuth.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (stubAuth.address() as AddressInfo).port;

    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    const logged: string[] = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origErr = console.error;
    console.log = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    console.warn = (...args: unknown[]) => logged.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));

    try {
      process.env.SUPABASE_URL = `http://127.0.0.1:${stubPort}`;
      process.env.SUPABASE_PUBLISHABLE_KEY = "test-anon-key";

      // 1) Auth provider 429 -> AuthProviderUnavailableError (503)
      stubMode = "429";
      await assert.rejects(() => verifySupabaseJwt("secret-jwt-value-429", 200), AuthProviderUnavailableError);

      // 2) JSON body read timeout -> AuthProviderUnavailableError (503)
      stubMode = "body_hang";
      await assert.rejects(() => verifySupabaseJwt("secret-jwt-body-hang", 80), AuthProviderUnavailableError);

      // 3) Network error (unreachable port) -> AuthProviderUnavailableError (503)
      process.env.SUPABASE_URL = "http://127.0.0.1:1";
      await assert.rejects(() => verifySupabaseJwt("secret-jwt-net-err", 300), AuthProviderUnavailableError);

      // 4) WS ticket default TTL is 30s; short-TTL ticket expires and is rejected with 4001
      assert.equal(DASHBOARD_WS_TICKET_TTL_MS, 30_000);
      assert.equal(MAX_DASHBOARD_WS_TICKETS, 2_000);
      const { ticket: shortTicket } = issueDashboardWsTicket(MOCK_ACTORS["tok-student"], 30);
      await new Promise((r) => setTimeout(r, 60));
      const expCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(shortTicket)}`);
        ws.on("close", (code) => resolve(code));
      });
      assert.equal(expCode, 4001);

      // 5) Parallel Promise.all single-ticket consumption -> strictly 1 succeeds, 1 closes 4001
      const { ticket: raceTicket } = issueDashboardWsTicket(MOCK_ACTORS["tok-student"]);
      const connectWithTicket = (tk: string) =>
        new Promise<{ ok: boolean; code: number }>((resolve) => {
          const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(tk)}`);
          let done = false;
          ws.once("message", () => {
            if (!done) {
              done = true;
              ws.close();
              resolve({ ok: true, code: 1000 });
            }
          });
          ws.once("close", (code) => {
            if (!done) {
              done = true;
              resolve({ ok: false, code });
            }
          });
        });
      const [c1, c2] = await Promise.all([
        connectWithTicket(raceTicket),
        connectWithTicket(raceTicket),
      ]);
      assert.equal([c1.ok, c2.ok].filter(Boolean).length, 1);
      assert.equal([c1.ok, c2.ok].filter((x) => !x).length, 1);
      const failed = c1.ok ? c2 : c1;
      assert.equal(failed.code, 4001);

      // 6 & 7) Capacity cap rejects new ticket without evicting active tickets; expired tickets are pruned first
      clearDashboardWsTicketsForTest();
      const firstActive = issueDashboardWsTicket(MOCK_ACTORS["tok-student"], 30_000, 3);
      issueDashboardWsTicket(MOCK_ACTORS["tok-student"], 30_000, 3);
      issueDashboardWsTicket(MOCK_ACTORS["tok-student"], 30, 3); // expires shortly
      assert.throws(
        () => issueDashboardWsTicket(MOCK_ACTORS["tok-student"], 30_000, 3),
        WsTicketCapacityError
      );
      // Wait for the 3rd ticket to expire -> pruning frees slot while firstActive remains valid
      await new Promise((r) => setTimeout(r, 60));
      const afterPrune = issueDashboardWsTicket(MOCK_ACTORS["tok-student"], 30_000, 3);
      assert.ok(afterPrune.ticket);
      const activeStillWorks = await connectWithTicket(firstActive.ticket);
      assert.equal(activeStillWorks.ok, true);
      clearDashboardWsTicketsForTest();

      // 8) Dual credentials (?ticket= AND Authorization header together) -> rejected 4001
      const { ticket: dualTicket } = issueDashboardWsTicket(MOCK_ACTORS["tok-student"]);
      const dualCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?ticket=${encodeURIComponent(dualTicket)}`, {
          headers: { Authorization: "Bearer tok-student" },
        });
        ws.on("close", (code) => resolve(code));
      });
      assert.equal(dualCode, 4001);

      // 9) Raw JWT query string always rejected 4001
      const rawJwtCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsBaseUrl}/ws/dashboard?token=secret-jwt-in-url`);
        ws.on("close", (code) => resolve(code));
      });
      assert.equal(rawJwtCode, 4001);

      // 10) Neither JWTs nor ticket values appear in server logs
      const allLogs = logged.join("\n");
      assert.equal(allLogs.includes("secret-jwt-value-429"), false);
      assert.equal(allLogs.includes("secret-jwt-body-hang"), false);
      assert.equal(allLogs.includes("secret-jwt-net-err"), false);
      assert.equal(allLogs.includes("secret-jwt-in-url"), false);
      assert.equal(allLogs.includes(dualTicket), false);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origErr;
      clearDashboardWsTicketsForTest();
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
      else process.env.SUPABASE_PUBLISHABLE_KEY = prevKey;
      stubAuth.closeAllConnections?.();
      await new Promise<void>((resolve) => stubAuth.close(() => resolve()));
    }
  });

  it("12. TASK 073: Auth Admin key compatibility (legacy JWT vs sb_secret_ vs publishable/unknown) & safe 403 diagnostics", () => {
    // 1) Legacy JWT format -> sends BOTH apikey and Authorization: Bearer
    const fakeLegacyJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.sig123";
    const legacyHeaders = buildAdminHeaders(fakeLegacyJwt, { "Content-Type": "application/json" });
    assert.equal(legacyHeaders.apikey, fakeLegacyJwt);
    assert.equal(legacyHeaders.Authorization, `Bearer ${fakeLegacyJwt}`);
    assert.equal(legacyHeaders["Content-Type"], "application/json");

    // 2) New sb_secret_ format -> sends ONLY apikey (NEVER Authorization: Bearer)
    const fakeSecretKey = "sb_secret_TestKeyValue1234567890abcdef";
    const secretHeaders = buildAdminHeaders(fakeSecretKey);
    assert.equal(secretHeaders.apikey, fakeSecretKey);
    assert.equal("Authorization" in secretHeaders, false);

    // 3) sb_publishable_ & unknown/empty formats -> fail-closed rejection
    assert.throws(
      () => buildAdminHeaders("sb_publishable_NotAllowedForAdmin123456"),
      /publishable key/i
    );
    assert.throws(() => buildAdminHeaders(""), /empty/i);
    assert.throws(() => buildAdminHeaders("random-unknown-format"), /Unsupported Admin key format/i);

    // 4) HTTP 403 safe diagnostics extracts ONLY allowlisted fields and caps msg at 120 chars
    const longMsg = "User not allowed " + "x".repeat(200);
    const diag403 = extractSafeSupabaseError(
      JSON.stringify({
        code: 403,
        error_code: "not_admin",
        msg: longMsg,
        raw_internal_debug: "SHOULD_NOT_APPEAR",
      })
    );
    assert.equal(diag403.includes("error_code=not_admin"), true);
    assert.equal(diag403.includes("code=403"), true);
    assert.equal(diag403.includes("SHOULD_NOT_APPEAR"), false);
    const msgPart = diag403.split("msg=")[1] ?? "";
    assert.ok(msgPart.length <= 120, `Expected msg <= 120 chars, got ${msgPart.length}`);
    assert.equal(extractSafeSupabaseError("<html>403 Forbidden</html>"), "non_json_error");

    // 5) Secret/JWT/token leakage prevention inside error messages
    const leakyPayload = JSON.stringify({
      error_code: "bad_jwt",
      message: `Rejected Bearer ${fakeLegacyJwt} and ${fakeSecretKey} and sb_publishable_ABC1234567890`,
    });
    const safeDiag = extractSafeSupabaseError(leakyPayload);
    assert.equal(safeDiag.includes(fakeLegacyJwt), false);
    assert.equal(safeDiag.includes(fakeSecretKey), false);
    assert.equal(safeDiag.includes("sb_publishable_ABC1234567890"), false);
    assert.equal(safeDiag.includes("[REDACTED]"), true);
  });

  it("13. TASK 087: Dynamic Supabase admin config, cache invalidation, and fail-closed profile lookup (503)", async () => {
    type ProfileStubMode = "inactive" | "admin" | "empty" | "error500";
    let profileMode: ProfileStubMode = "empty";
    const stubAuthUid = "11111111-1111-4111-8111-111111111111";

    const stubSupabase = http.createServer((req, res) => {
      const pathname = (req.url ?? "").split("?")[0];
      if (pathname === "/auth/v1/user") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            id: stubAuthUid,
            email: "user@shavq.invalid",
            user_metadata: { full_name: "Stub User" },
          })
        );
        return;
      }

      if (pathname === "/rest/v1/users") {
        res.setHeader("Content-Type", "application/json");
        if (profileMode === "error500") {
          res.statusCode = 500;
          res.end(JSON.stringify({ message: "simulated supabase lookup failure" }));
          return;
        }
        const wantsObject = String(req.headers.accept ?? "").includes(
          "vnd.pgrst.object+json"
        );
        if (profileMode === "empty") {
          if (wantsObject) {
            res.statusCode = 406;
            res.end(
              JSON.stringify({
                code: "PGRST116",
                details: "The result contains 0 rows",
                hint: null,
                message: "JSON object requested, multiple (or no) rows returned",
              })
            );
          } else {
            res.statusCode = 200;
            res.end(JSON.stringify([]));
          }
          return;
        }
        const row =
          profileMode === "inactive"
            ? {
                id: "21111111-1111-4111-8111-111111111101",
                role: "student",
                is_active: false,
                email: "inactive@shavq.invalid",
                full_name: "Inactive User",
              }
            : {
                id: "21111111-1111-4111-8111-111111111102",
                role: "admin",
                is_active: true,
                email: "admin@shavq.invalid",
                full_name: "Real DB Admin",
              };
        res.statusCode = 200;
        res.end(JSON.stringify(wantsObject ? row : [row]));
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => stubSupabase.listen(0, "127.0.0.1", () => resolve()));
    const stubPort = (stubSupabase.address() as AddressInfo).port;
    const stubUrl = `http://127.0.0.1:${stubPort}`;

    const prevUrl = process.env.SUPABASE_URL;
    const prevPubKey = process.env.SUPABASE_PUBLISHABLE_KEY;
    const prevServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const prevDatabaseUrl = process.env.DATABASE_URL;

    try {
      // 1) Dynamic environment loading & cache invalidation in getSupabaseAdmin()
      delete process.env.DATABASE_URL;
      setDbPoolForTest(null);
      process.env.SUPABASE_URL = "";
      process.env.SUPABASE_SERVICE_ROLE_KEY = "";
      assert.equal(getSupabaseAdmin(), null);

      process.env.SUPABASE_URL = stubUrl;
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_key_alpha_123456";
      const clientA = getSupabaseAdmin();
      assert.ok(clientA, "Dynamic SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY must create client");
      assert.equal(getSupabaseAdmin(), clientA, "Unchanged URL/key must reuse cached client");

      process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_key_beta_654321";
      const clientB = getSupabaseAdmin();
      assert.ok(clientB);
      assert.notEqual(clientB, clientA, "Changing service role key must invalidate cache");

      process.env.SUPABASE_URL = `http://localhost:${stubPort}`;
      const clientC = getSupabaseAdmin();
      assert.ok(clientC);
      assert.notEqual(clientC, clientB, "Changing SUPABASE_URL must invalidate cache");

      // Incomplete config returns null and clears cache
      process.env.SUPABASE_URL = stubUrl;
      process.env.SUPABASE_SERVICE_ROLE_KEY = "";
      assert.equal(getSupabaseAdmin(), null);

      // 2) Missing profile provider (no PG, no Supabase Admin) => 503 fail-closed
      process.env.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";
      await assert.rejects(
        () => verifySupabaseJwt("valid-jwt-no-provider", 500),
        AuthProviderUnavailableError
      );

      // Protected routes /api/auth/me and /api/auth/ws-ticket MUST return 503 (never 200/201)
      setTokenVerifierForTest(null);
      const meNoProv = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer valid-jwt-no-provider" },
      });
      assert.equal(meNoProv.status, 503);
      const meNoProvBody = (await meNoProv.json()) as { code?: string };
      assert.equal(meNoProvBody.code, "AUTH_PROVIDER_UNAVAILABLE");

      const wsNoProv = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer valid-jwt-no-provider" },
      });
      assert.equal(wsNoProv.status, 503);
      const wsNoProvBody = (await wsNoProv.json()) as { code?: string };
      assert.equal(wsNoProvBody.code, "AUTH_PROVIDER_UNAVAILABLE");

      // 3) PostgreSQL lookup failure => normalized to AuthProviderUnavailableError (503, not 401)
      const failingPool = {
        query: async () => {
          throw new Error("ECONNREFUSED");
        },
      } as unknown as Pool;
      setDbPoolForTest(failingPool);
      await assert.rejects(
        () => verifySupabaseJwt("valid-jwt-pg-fail", 500),
        AuthProviderUnavailableError
      );
      const mePgFail = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer valid-jwt-pg-fail" },
      });
      assert.equal(mePgFail.status, 503);
      setDbPoolForTest(null);

      // 4) Supabase Admin lookup failure => AuthProviderUnavailableError (503)
      process.env.SUPABASE_SERVICE_ROLE_KEY = "sb_secret_test_key_live_stub";
      profileMode = "error500";
      await assert.rejects(
        () => verifySupabaseJwt("valid-jwt-sb-fail", 500),
        AuthProviderUnavailableError
      );
      const meSbFail = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer valid-jwt-sb-fail" },
      });
      assert.equal(meSbFail.status, 503);

      // 5) Inactive user remains inactive (403 on /api/auth/me and /api/auth/ws-ticket)
      profileMode = "inactive";
      const inactiveActor = await verifySupabaseJwt("valid-jwt-inactive", 500);
      assert.ok(inactiveActor);
      assert.equal(inactiveActor.isActive, false);
      const meInactive = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer valid-jwt-inactive" },
      });
      assert.equal(meInactive.status, 403);
      const wsInactive = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer valid-jwt-inactive" },
      });
      assert.equal(wsInactive.status, 403);

      // 6) Admin role remains admin (200 on /api/admin/audit-logs)
      profileMode = "admin";
      const adminActor = await verifySupabaseJwt("valid-jwt-admin", 500);
      assert.ok(adminActor);
      assert.equal(adminActor.role, "admin");
      assert.equal(adminActor.isActive, true);
      const adminResp = await fetch(`${baseUrl}/api/admin/audit-logs`, {
        headers: { Authorization: "Bearer valid-jwt-admin" },
      });
      assert.equal(adminResp.status, 200);

      // 7) Missing profile row defaults to student ONLY after successful provider lookup
      profileMode = "empty";
      const newStudentActor = await verifySupabaseJwt("valid-jwt-new-user", 500);
      assert.ok(newStudentActor);
      assert.equal(newStudentActor.role, "student");
      assert.equal(newStudentActor.isActive, true);
      assert.equal(newStudentActor.authUserId, stubAuthUid);
    } finally {
      setDbPoolForTest(null);
      setTokenVerifierForTest(async (t) => MOCK_ACTORS[t] ?? null);
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevPubKey === undefined) delete process.env.SUPABASE_PUBLISHABLE_KEY;
      else process.env.SUPABASE_PUBLISHABLE_KEY = prevPubKey;
      if (prevServiceKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevServiceKey;
      if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDatabaseUrl;
      getSupabaseAdmin(); // Reset cache to restored env
      stubSupabase.closeAllConnections?.();
      await new Promise<void>((resolve) => stubSupabase.close(() => resolve()));
    }
  });
});
