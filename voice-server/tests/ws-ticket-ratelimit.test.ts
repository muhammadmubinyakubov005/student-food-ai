import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { afterEach, describe, it } from "node:test";
import express from "express";
import http from "node:http";
import { createApp } from "../src/app.js";
import {
  AuthActor,
  createRateLimiter,
  InMemoryRateLimitStore,
  MAX_RATE_LIMIT_BUCKETS,
  normalizeIp,
  RateLimitCapacityError,
  RateLimitStore,
  setTokenVerifierForTest,
} from "../src/middleware/security.js";

const STUDENT_A: AuthActor = {
  authenticated: true,
  authUserId: "aaaa1111-1111-4111-8111-111111111111",
  userId: "bbbb1111-1111-4111-8111-111111111111",
  email: "student-a@shavq.invalid",
  fullName: "Student A",
  role: "student",
  isActive: true,
  authMode: "supabase_jwt",
};

const STUDENT_B: AuthActor = {
  authenticated: true,
  authUserId: "aaaa2222-2222-4222-8222-222222222222",
  userId: "bbbb2222-2222-4222-8222-222222222222",
  email: "student-b@shavq.invalid",
  fullName: "Student B",
  role: "student",
  isActive: true,
  authMode: "supabase_jwt",
};

async function startServer(server: http.Server): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      ),
  };
}

describe("TASK 035 — Pre-Auth IP & Dedicated WS-Ticket Rate Limit Hardening (F-34-3)", () => {
  afterEach(() => {
    setTokenVerifierForTest(null);
  });

  it("1 & 3. Pre-auth IP limiter blocks fake-token flood BEFORE invoking auth provider", async () => {
    let verifierCalls = 0;
    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 3, userMax: 10 },
      tokenVerifier: async () => {
        verifierCalls += 1;
        return null;
      },
    });
    const { baseUrl, close } = await startServer(server);
    try {
      // First 3 invalid-token attempts reach auth verifier -> 401
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            Authorization: `Bearer fake-invalid-token-${i}`,
            "X-Forwarded-For": "203.0.113.10",
          },
        });
        assert.equal(res.status, 401);
      }
      assert.equal(verifierCalls, 3);

      // 4th and 5th attempts MUST be blocked by pre-auth IP limiter (429)
      // WITHOUT calling tokenVerifier at all!
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            Authorization: `Bearer fake-invalid-token-extra-${i}`,
            "X-Forwarded-For": "203.0.113.10",
          },
        });
        assert.equal(res.status, 429);
      }
      assert.equal(verifierCalls, 3, "Auth provider must NOT be called after IP limit exceeded");
    } finally {
      await close();
    }
  });

  it("2. Different client IPs are tracked independently", async () => {
    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 10 },
      tokenVerifier: async (t) => (t === "tok-a" ? STUDENT_A : t === "tok-b" ? STUDENT_B : null),
    });
    const { baseUrl, close } = await startServer(server);
    try {
      // Exhaust IP 1
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            Authorization: "Bearer tok-a",
            "X-Forwarded-For": "203.0.113.11",
          },
        });
        assert.equal(res.status, 201);
      }
      const blockedIp1 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-a",
          "X-Forwarded-For": "203.0.113.11",
        },
      });
      assert.equal(blockedIp1.status, 429);

      // IP 2 MUST still succeed cleanly
      const allowedIp2 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok-b",
          "X-Forwarded-For": "203.0.113.22",
        },
      });
      assert.equal(allowedIp2.status, 201);
    } finally {
      await close();
    }
  });

  it("4. Authenticated user limiter is enforced independently across IPs", async () => {
    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 10, userMax: 2 },
      tokenVerifier: async (t) => (t === "tok-a" ? STUDENT_A : t === "tok-b" ? STUDENT_B : null),
    });
    const { baseUrl, close } = await startServer(server);
    try {
      // Student A makes 2 requests from 2 different IPs -> succeeds
      const r1 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-a", "X-Forwarded-For": "203.0.113.31" },
      });
      assert.equal(r1.status, 201);

      const r2 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-a", "X-Forwarded-For": "203.0.113.32" },
      });
      assert.equal(r2.status, 201);

      // Student A's 3rd request from yet another IP MUST hit per-user ws-ticket limiter -> 429
      const r3 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-a", "X-Forwarded-For": "203.0.113.33" },
      });
      assert.equal(r3.status, 429);
      assert.equal(r3.headers.get("x-ratelimit-limit"), "2");
      assert.equal(r3.headers.get("x-ratelimit-remaining"), "0");

      // Student B is unaffected -> 201
      const rB = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-b", "X-Forwarded-For": "203.0.113.33" },
      });
      assert.equal(rB.status, 201);
    } finally {
      await close();
    }
  });

  it("5. 429 responses include a valid positive integer Retry-After header", async () => {
    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 30_000, ipMax: 1, userMax: 5 },
      tokenVerifier: async () => null,
    });
    const { baseUrl, close } = await startServer(server);
    try {
      const first = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "203.0.113.40" },
      });
      assert.equal(first.status, 401);

      const second = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "203.0.113.40" },
      });
      assert.equal(second.status, 429);
      const retryAfter = second.headers.get("retry-after");
      assert.ok(retryAfter !== null, "Retry-After header must be present on 429");
      const seconds = Number(retryAfter);
      assert.equal(Number.isInteger(seconds), true);
      assert.ok(seconds >= 1 && seconds <= 30, `Expected 1..30s Retry-After, got ${seconds}`);
    } finally {
      await close();
    }
  });

  it("6. Proxy header spoofing (X-Forwarded-For) cannot bypass IP rate limit", async () => {
    // 6A: Direct connection (trustProxy: false) ignores spoofed X-Forwarded-For completely
    const directApp = createApp({
      disableRateLimit: false,
      trustProxy: false,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 10 },
      tokenVerifier: async () => null,
    });
    const direct = await startServer(directApp.server);
    try {
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${direct.baseUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            Authorization: "Bearer spoof",
            "X-Forwarded-For": `198.51.100.${i}`,
          },
        });
        assert.equal(res.status, 401);
      }
      // Rotating X-Forwarded-For on 3rd request MUST still hit 429 (resolved to 127.0.0.1)
      const spoofed3 = await fetch(`${direct.baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          Authorization: "Bearer spoof",
          "X-Forwarded-For": "198.51.100.99",
        },
      });
      assert.equal(spoofed3.status, 429);
    } finally {
      await direct.close();
    }

    // 6B: Single trusted proxy (trustProxy: 1) uses rightmost proxy-appended IP, ignoring spoofed leftmost IPs
    const proxyApp = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 10 },
      tokenVerifier: async () => null,
    });
    const proxied = await startServer(proxyApp.server);
    try {
      for (let i = 1; i <= 2; i++) {
        const res = await fetch(`${proxied.baseUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: {
            Authorization: "Bearer spoof",
            "X-Forwarded-For": `10.0.0.${i}, 203.0.113.55`,
          },
        });
        assert.equal(res.status, 401);
      }
      // Changing spoofed leftmost IP while proxy-appended rightmost IP stays 203.0.113.55 -> 429
      const spoofedLeft = await fetch(`${proxied.baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: {
          Authorization: "Bearer spoof",
          "X-Forwarded-For": "172.16.0.250, 203.0.113.55",
        },
      });
      assert.equal(spoofedLeft.status, 429);
    } finally {
      await proxied.close();
    }
  });

  it("7. Limiter fails closed (503) without invoking downstream auth handler on internal store error", async () => {
    let downstreamCalled = false;
    const brokenStore: RateLimitStore = {
      increment() {
        throw new Error("Simulated limiter store failure");
      },
    };
    const miniApp = express();
    miniApp.post(
      "/test-ws-ticket",
      createRateLimiter({
        windowMs: 60_000,
        max: 10,
        keyPrefix: "ws-ticket-ip",
        store: brokenStore,
      }),
      (_req, res) => {
        downstreamCalled = true;
        res.status(201).json({ ticket: "should-not-happen" });
      }
    );
    const srv = http.createServer(miniApp);
    const { baseUrl, close } = await startServer(srv);
    try {
      const res = await fetch(`${baseUrl}/test-ws-ticket`, { method: "POST" });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { code?: string };
      assert.equal(body.code, "RATE_LIMITER_UNAVAILABLE");
      assert.equal(downstreamCalled, false, "Downstream handler must NOT run when limiter fails");
    } finally {
      await close();
    }
  });

  it("8. Exhausting ws-ticket rate limits causes NO regression on other API endpoints", async () => {
    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 2 },
      tokenVerifier: async (t) => (t === "tok-a" ? STUDENT_A : null),
    });
    const { baseUrl, close } = await startServer(server);
    try {
      // Exhaust ws-ticket limit for Student A + IP
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
          method: "POST",
          headers: { Authorization: "Bearer tok-a", "X-Forwarded-For": "203.0.113.80" },
        });
        assert.equal(res.status, 201);
      }
      const wsBlocked = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer tok-a", "X-Forwarded-For": "203.0.113.80" },
      });
      assert.equal(wsBlocked.status, 429);

      // /health and /api/auth/me MUST remain completely unaffected
      const healthRes = await fetch(`${baseUrl}/health`, {
        headers: { "X-Forwarded-For": "203.0.113.80" },
      });
      assert.equal(healthRes.status, 200);

      const meRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer tok-a", "X-Forwarded-For": "203.0.113.80" },
      });
      assert.equal(meRes.status, 200);
    } finally {
      await close();
    }
  });

  it("9. F-36-2: IPv4 and IPv4-mapped IPv6 (::ffff:) share the exact same rate-limit bucket", async () => {
    assert.equal(normalizeIp("::ffff:203.0.113.10"), "203.0.113.10");
    assert.equal(normalizeIp("::FFFF:203.0.113.10"), "203.0.113.10");
    assert.equal(normalizeIp("203.0.113.10"), "203.0.113.10");

    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 10 },
      tokenVerifier: async () => null,
    });
    const { baseUrl, close } = await startServer(server);
    try {
      const r1 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "203.0.113.10" },
      });
      assert.equal(r1.status, 401);

      const r2 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "::ffff:203.0.113.10" },
      });
      assert.equal(r2.status, 401);

      // 3rd request using uppercase ::FFFF: mapped form MUST hit the same bucket -> 429
      const r3 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "::FFFF:203.0.113.10" },
      });
      assert.equal(r3.status, 429);
    } finally {
      await close();
    }
  });

  it("10. F-36-2: IPv6 uppercase/lowercase share the exact same bucket and invalid inputs map to unknown", async () => {
    assert.equal(normalizeIp("2001:DB8::A1"), "2001:db8::a1");
    assert.equal(normalizeIp("[2001:DB8::A1]"), "2001:db8::a1");
    assert.equal(normalizeIp(""), "unknown");
    assert.equal(normalizeIp("not-an-ip-address"), "unknown");

    const { server } = createApp({
      disableRateLimit: false,
      trustProxy: 1,
      wsTicketRateLimit: { windowMs: 60_000, ipMax: 2, userMax: 10 },
      tokenVerifier: async () => null,
    });
    const { baseUrl, close } = await startServer(server);
    try {
      const r1 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "2001:DB8::A1" },
      });
      assert.equal(r1.status, 401);

      const r2 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "2001:db8::a1" },
      });
      assert.equal(r2.status, 401);

      const r3 = await fetch(`${baseUrl}/api/auth/ws-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer bad", "X-Forwarded-For": "2001:Db8::a1" },
      });
      assert.equal(r3.status, 429);
    } finally {
      await close();
    }
  });

  it("11-12. F-36-1: hard cap returns 503 RATE_LIMIT_CAPACITY_EXCEEDED without evicting active buckets, and active buckets keep working", async () => {
    assert.equal(MAX_RATE_LIMIT_BUCKETS, 10_000);
    const boundedStore = new InMemoryRateLimitStore(2, 60_000);
    let downstreamCalls = 0;

    const miniApp = express();
    miniApp.set("trust proxy", 1);
    miniApp.post(
      "/cap-test",
      createRateLimiter({
        windowMs: 60_000,
        max: 5,
        keyPrefix: "ws-ticket-ip",
        store: boundedStore,
      }),
      (_req, res) => {
        downstreamCalls += 1;
        res.status(201).json({ ok: true });
      }
    );

    const srv = http.createServer(miniApp);
    const { baseUrl, close } = await startServer(srv);
    try {
      // Fill capacity with 2 active IPs
      const ip1 = await fetch(`${baseUrl}/cap-test`, {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.1" },
      });
      assert.equal(ip1.status, 201);

      const ip2 = await fetch(`${baseUrl}/cap-test`, {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.2" },
      });
      assert.equal(ip2.status, 201);
      assert.equal(boundedStore.size, 2);

      // 3rd distinct IP MUST fail closed with 503 RATE_LIMIT_CAPACITY_EXCEEDED
      const callsBeforeCap = downstreamCalls;
      const ip3 = await fetch(`${baseUrl}/cap-test`, {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.3" },
      });
      assert.equal(ip3.status, 503);
      const body = (await ip3.json()) as { code?: string };
      assert.equal(body.code, "RATE_LIMIT_CAPACITY_EXCEEDED");
      assert.equal(downstreamCalls, callsBeforeCap, "Downstream must not run on capacity 503");
      assert.equal(boundedStore.size, 2, "Active buckets must never be evicted");

      // Existing active IP 1 MUST continue working cleanly after capacity error
      const ip1Again = await fetch(`${baseUrl}/cap-test`, {
        method: "POST",
        headers: { "X-Forwarded-For": "203.0.113.1" },
      });
      assert.equal(ip1Again.status, 201);
      assert.equal(ip1Again.headers.get("x-ratelimit-remaining"), "3");
    } finally {
      await close();
    }
  });

  it("13. F-36-1: expired buckets are cleaned up and cleanup is throttled (no full scan on every request)", () => {
    const store = new InMemoryRateLimitStore(3, 5_000);
    const t0 = 1_000_000;

    // Insert 3 buckets at t0 (first prune runs once at t0 when size>0 on 2nd call)
    store.increment("ws-ticket-ip:ip:203.0.113.1", 10_000, t0);
    store.increment("ws-ticket-ip:ip:203.0.113.2", 10_000, t0 + 10);
    store.increment("ws-ticket-ip:ip:203.0.113.3", 10_000, t0 + 20);
    assert.equal(store.size, 3);

    const prunesAfterFill = store.pruneCount;
    // 50 requests within the 5000ms prune interval MUST NOT trigger repeated full scans
    for (let i = 0; i < 50; i++) {
      store.increment("ws-ticket-ip:ip:203.0.113.1", 10_000, t0 + 100 + i);
    }
    assert.equal(
      store.pruneCount,
      prunesAfterFill,
      "Throttled cleanup must not scan Map on every request"
    );

    // At capacity before expiry -> new key throws RateLimitCapacityError without evicting active keys
    assert.throws(
      () => store.increment("ws-ticket-ip:ip:203.0.113.4", 10_000, t0 + 500),
      RateLimitCapacityError
    );
    assert.equal(store.size, 3);

    // After window expiry (t0 + 11_000), expired buckets are reclaimed and new key succeeds
    const b4 = store.increment("ws-ticket-ip:ip:203.0.113.4", 10_000, t0 + 11_000);
    assert.equal(b4.count, 1);
    assert.equal(store.size, 1, "Expired buckets must be removed on cleanup");
    assert.ok(store.pruneCount > prunesAfterFill);
  });
});
