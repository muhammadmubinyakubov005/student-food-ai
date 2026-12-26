import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildDashboardWsUrl,
  createDashboardWsController,
  DashboardWsCloseEventLike,
  DashboardWsLike,
  DashboardWsMessageEventLike,
  DashboardWsTicketResponse,
  DashboardWsTicketResult,
  parseJsonApiResponse,
} from "../src/lib/dashboardWsClient";

interface FakeSocket extends DashboardWsLike {
  readonly url: string;
  closed: boolean;
  triggerOpen: () => void;
  triggerClose: (event?: DashboardWsCloseEventLike) => void;
  triggerError: () => void;
  triggerMessage: (payload: unknown) => void;
}

function createFakeSocket(url: string): FakeSocket {
  const socket: FakeSocket = {
    url,
    closed: false,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    close() {
      socket.closed = true;
    },
    triggerOpen() {
      socket.onopen?.();
    },
    triggerClose(event?: DashboardWsCloseEventLike) {
      socket.onclose?.(event);
    },
    triggerError() {
      socket.onerror?.();
    },
    triggerMessage(payload: unknown) {
      const event: DashboardWsMessageEventLike = {
        data: typeof payload === "string" ? payload : JSON.stringify(payload),
      };
      socket.onmessage?.(event);
    },
  };
  return socket;
}

interface ScheduledTimer {
  id: number;
  delayMs: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeTimers() {
  let nextId = 1;
  const timers: ScheduledTimer[] = [];

  const scheduleTimer = (
    fn: () => void,
    delayMs: number
  ): ReturnType<typeof setTimeout> => {
    const id = nextId++;
    timers.push({ id, delayMs, fn, cleared: false });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimer = (id: ReturnType<typeof setTimeout>): void => {
    const numericId = id as unknown as number;
    const entry = timers.find((t) => t.id === numericId);
    if (entry) {
      entry.cleared = true;
    }
  };

  const runNext = (): boolean => {
    const pending = timers.find((t) => !t.cleared);
    if (!pending) return false;
    pending.cleared = true;
    pending.fn();
    return true;
  };

  const pendingCount = (): number => timers.filter((t) => !t.cleared).length;

  return { timers, scheduleTimer, clearTimer, runNext, pendingCount };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("Dashboard WebSocket single-use ticket integration", () => {
  it("1-3. fetches ticket and connects using ?ticket= without raw JWT ?token=", async () => {
    const sampleJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig";
    const sampleTicket = "opaque_ticket_abc123_XYZ";
    const openedUrls: string[] = [];
    const connectionStates: boolean[] = [];
    const receivedSnapshots: unknown[] = [];
    let ticketCalls = 0;

    let activeSocket: FakeSocket | null = null;
    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz/",
      requestTicket: async () => {
        ticketCalls += 1;
        return {
          ok: true,
          status: 201,
          data: { ticket: sampleTicket, expiresInSeconds: 30 },
        };
      },
      onStateUpdate: (data) => receivedSnapshots.push(data),
      onConnectionChange: (connected) => connectionStates.push(connected),
      createWebSocket: (url) => {
        openedUrls.push(url);
        activeSocket = createFakeSocket(url);
        return activeSocket;
      },
    });

    controller.start();
    await flushMicrotasks();

    assert.equal(ticketCalls, 1);
    assert.equal(openedUrls.length, 1);

    const parsedUrl = new URL(openedUrls[0]);
    assert.equal(parsedUrl.protocol, "wss:");
    assert.equal(parsedUrl.pathname, "/ws/dashboard");
    assert.equal(parsedUrl.searchParams.get("ticket"), sampleTicket);
    assert.equal(parsedUrl.searchParams.has("token"), false);
    assert.equal(openedUrls[0].includes("token="), false);
    assert.equal(openedUrls[0].includes(sampleJwt), false);

    assert.ok(activeSocket !== null);
    (activeSocket as FakeSocket).triggerOpen();
    (activeSocket as FakeSocket).triggerMessage({
      type: "state_update",
      data: { orders: [] },
    });

    assert.equal(connectionStates[connectionStates.length - 1], true);
    assert.deepEqual(receivedSnapshots, [{ orders: [] }]);

    controller.stop();
  });

  it("buildDashboardWsUrl rejects empty or whitespace tickets", () => {
    assert.throws(() => buildDashboardWsUrl("https://voice.shavq.uz", ""));
    assert.throws(() => buildDashboardWsUrl("https://voice.shavq.uz", "   "));
    const url = buildDashboardWsUrl("http://localhost:8080/", "tk+1/2=3");
    assert.equal(url, "ws://localhost:8080/ws/dashboard?ticket=tk%2B1%2F2%3D3");
    assert.equal(url.includes("token="), false);
  });

  it("4. requests a brand-new single-use ticket on every reconnect", async () => {
    const fakeTimers = createFakeTimers();
    const tickets = ["ticket-fresh-1", "ticket-fresh-2", "ticket-fresh-3"];
    let ticketIndex = 0;
    const sockets: FakeSocket[] = [];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        const ticket = tickets[ticketIndex++] ?? `ticket-extra-${ticketIndex}`;
        return { ok: true, status: 201, data: { ticket, expiresInSeconds: 30 } };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();
    assert.equal(sockets.length, 1);
    assert.equal(
      new URL(sockets[0].url).searchParams.get("ticket"),
      "ticket-fresh-1"
    );

    sockets[0].triggerOpen();
    sockets[0].triggerMessage({ type: "state_update", data: {} });
    sockets[0].triggerClose({ code: 1006 });
    assert.equal(fakeTimers.pendingCount(), 1);

    assert.equal(fakeTimers.runNext(), true);
    await flushMicrotasks();
    assert.equal(sockets.length, 2);
    assert.equal(
      new URL(sockets[1].url).searchParams.get("ticket"),
      "ticket-fresh-2"
    );

    sockets[1].triggerOpen();
    sockets[1].triggerMessage({ type: "state_update", data: {} });
    sockets[1].triggerClose({ code: 1006 });
    assert.equal(fakeTimers.runNext(), true);
    await flushMicrotasks();
    assert.equal(sockets.length, 3);
    assert.equal(
      new URL(sockets[2].url).searchParams.get("ticket"),
      "ticket-fresh-3"
    );

    const uniqueTickets = new Set(
      sockets.map((s) => new URL(s.url).searchParams.get("ticket"))
    );
    assert.equal(uniqueTickets.size, 3);

    controller.stop();
  });

  it("5. stops immediately on 401 without reconnect loop and triggers re-auth callback", async () => {
    const fakeTimers = createFakeTimers();
    let ticketCalls = 0;
    let wsCalls = 0;
    let authRequiredCalls = 0;

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        ticketCalls += 1;
        return { ok: false, status: 401, error: "Unauthorized" };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      onAuthRequired: () => {
        authRequiredCalls += 1;
      },
      createWebSocket: (url) => {
        wsCalls += 1;
        return createFakeSocket(url);
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();

    assert.equal(ticketCalls, 1);
    assert.equal(wsCalls, 0);
    assert.equal(authRequiredCalls, 1);
    assert.equal(fakeTimers.timers.length, 0);
    assert.equal(fakeTimers.pendingCount(), 0);

    controller.stop();
  });

  it("6. applies bounded exponential backoff on 429 rate-limit responses", async () => {
    const fakeTimers = createFakeTimers();
    let ticketCalls = 0;
    let wsCalls = 0;

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        ticketCalls += 1;
        return { ok: false, status: 429, error: "Too Many Requests" };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        wsCalls += 1;
        return createFakeSocket(url);
      },
      maxReconnectAttempts: 4,
      rateLimitBaseDelayMs: 10_000,
      rateLimitMaxDelayMs: 60_000,
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();

    while (fakeTimers.runNext()) {
      await flushMicrotasks();
    }

    assert.equal(wsCalls, 0);
    assert.equal(ticketCalls, 5);
    assert.deepEqual(
      fakeTimers.timers.map((t) => t.delayMs),
      [10_000, 20_000, 40_000, 60_000]
    );
    assert.equal(fakeTimers.pendingCount(), 0);

    controller.stop();
  });

  it("7. applies bounded retry on 503 service-unavailable responses", async () => {
    const fakeTimers = createFakeTimers();
    let ticketCalls = 0;
    let wsCalls = 0;

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        ticketCalls += 1;
        return {
          ok: false,
          status: 503,
          error: "WS_TICKET_CAPACITY_EXCEEDED",
        };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        wsCalls += 1;
        return createFakeSocket(url);
      },
      maxReconnectAttempts: 5,
      baseRetryDelayMs: 2_000,
      maxRetryDelayMs: 30_000,
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();

    while (fakeTimers.runNext()) {
      await flushMicrotasks();
    }

    assert.equal(wsCalls, 0);
    assert.equal(ticketCalls, 6);
    assert.deepEqual(
      fakeTimers.timers.map((t) => t.delayMs),
      [2_000, 4_000, 8_000, 16_000, 30_000]
    );
    assert.equal(fakeTimers.pendingCount(), 0);

    controller.stop();
  });

  it("8. never opens WebSocket when ticket fetch fails (network error or empty ticket)", async () => {
    const fakeTimers = createFakeTimers();
    let wsCalls = 0;
    let callNum = 0;

    const responses: Array<() => Promise<DashboardWsTicketResult>> = [
      async () => {
        throw new Error("Network unreachable");
      },
      async () => ({ ok: true, status: 201, data: { ticket: "   " } }),
      async () => ({ ok: false, status: 500, error: "Internal error" }),
    ];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        const fn = responses[callNum++];
        return fn ? fn() : { ok: false, status: 503 };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        wsCalls += 1;
        return createFakeSocket(url);
      },
      maxReconnectAttempts: 2,
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();
    while (fakeTimers.runNext()) {
      await flushMicrotasks();
    }

    assert.equal(wsCalls, 0);
    controller.stop();
  });

  it("9. unmount cleans up pending timers, closes active socket, and discards late tickets", async () => {
    const fakeTimers = createFakeTimers();
    const sockets: FakeSocket[] = [];

    const controllerA = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => ({
        ok: true,
        status: 201,
        data: { ticket: "ticket-active-1" },
      }),
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controllerA.start();
    await flushMicrotasks();
    assert.equal(sockets.length, 1);
    assert.equal(sockets[0].closed, false);

    sockets[0].triggerClose({ code: 1006 });
    assert.equal(fakeTimers.pendingCount(), 1);

    controllerA.stop();
    assert.equal(fakeTimers.pendingCount(), 0);

    const controllerB = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => ({
        ok: true,
        status: 201,
        data: { ticket: "ticket-active-2" },
      }),
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controllerB.start();
    await flushMicrotasks();
    assert.equal(sockets.length, 2);
    assert.equal(sockets[1].closed, false);

    controllerB.stop();
    assert.equal(sockets[1].closed, true);

    let resolveLateTicket: ((v: DashboardWsTicketResult) => void) | null = null;
    let lateWsCalls = 0;

    const controllerC = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: () =>
        new Promise<DashboardWsTicketResult>((resolve) => {
          resolveLateTicket = resolve;
        }),
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        lateWsCalls += 1;
        return createFakeSocket(url);
      },
    });

    controllerC.start();
    controllerC.stop();
    assert.ok(resolveLateTicket !== null);
    (resolveLateTicket as (v: DashboardWsTicketResult) => void)({
      ok: true,
      status: 201,
      data: { ticket: "ticket-arrived-after-unmount" },
    });
    await flushMicrotasks();

    assert.equal(lateWsCalls, 0);
  });

  it("10. never logs tickets or JWTs to console across success and error flows", async () => {
    const secretTicket = "SUPER_SECRET_WS_TICKET_987654321";
    const secretJwt = "eyJhbGciOiJIUzI1NiJ9.SECRET_JWT_PAYLOAD.SIGNATURE";
    const capturedLogs: string[] = [];

    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    const origInfo = console.info;
    const origDebug = console.debug;

    const capture = (...args: unknown[]) => {
      capturedLogs.push(args.map((a) => String(a)).join(" "));
    };

    console.log = capture;
    console.warn = capture;
    console.error = capture;
    console.info = capture;
    console.debug = capture;

    try {
      const fakeTimers = createFakeTimers();
      let activeSock: FakeSocket | null = null;

      const controller = createDashboardWsController({
        voiceServerUrl: "https://voice.shavq.uz",
        requestTicket: async () => ({
          ok: true,
          status: 201,
          data: { ticket: secretTicket, expiresInSeconds: 30 },
        }),
        onStateUpdate: () => {},
        onConnectionChange: () => {},
        createWebSocket: (url) => {
          activeSock = createFakeSocket(url);
          return activeSock;
        },
        scheduleTimer: fakeTimers.scheduleTimer,
        clearTimer: fakeTimers.clearTimer,
      });

      controller.start();
      await flushMicrotasks();

      assert.ok(activeSock !== null);
      (activeSock as FakeSocket).triggerOpen();
      (activeSock as FakeSocket).triggerMessage(`not-json-${secretJwt}`);
      (activeSock as FakeSocket).triggerError();
      (activeSock as FakeSocket).triggerClose({ code: 4001 });
      controller.stop();

      const allOutput = capturedLogs.join("\n");
      assert.equal(allOutput.includes(secretTicket), false);
      assert.equal(allOutput.includes(secretJwt), false);
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      console.error = origError;
      console.info = origInfo;
      console.debug = origDebug;
    }
  });

  it("11. F-30-2: onopen followed by backend 4001 close stops immediately (no infinite loop) and invokes onAuthRequired", async () => {
    const fakeTimers = createFakeTimers();
    let ticketCalls = 0;
    let authRequiredCalls = 0;
    const sockets: FakeSocket[] = [];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        ticketCalls += 1;
        return {
          ok: true,
          status: 201,
          data: { ticket: `ticket-4001-${ticketCalls}`, expiresInSeconds: 30 },
        };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      onAuthRequired: () => {
        authRequiredCalls += 1;
      },
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();
    assert.equal(sockets.length, 1);

    // Simulate backend HTTP 101 Upgrade (onopen) followed by async auth rejection (4001)
    sockets[0].triggerOpen();
    sockets[0].triggerClose({ code: 4001, reason: "Unauthorized" });

    assert.equal(ticketCalls, 1);
    assert.equal(authRequiredCalls, 1);
    assert.equal(fakeTimers.timers.length, 0);
    assert.equal(fakeTimers.pendingCount(), 0);

    controller.stop();
  });

  it("12. F-30-2: 4003 close stops fail-closed without conflating with 4001 onAuthRequired", async () => {
    const fakeTimers = createFakeTimers();
    let authRequiredCalls = 0;
    const sockets: FakeSocket[] = [];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => ({
        ok: true,
        status: 201,
        data: { ticket: "ticket-4003", expiresInSeconds: 30 },
      }),
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      onAuthRequired: () => {
        authRequiredCalls += 1;
      },
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();
    assert.equal(sockets.length, 1);

    sockets[0].triggerOpen();
    sockets[0].triggerClose({ code: 4003, reason: "Forbidden" });

    assert.equal(authRequiredCalls, 0);
    assert.equal(fakeTimers.timers.length, 0);
    assert.equal(fakeTimers.pendingCount(), 0);

    controller.stop();
  });

  it("13. F-30-2: 1006 disconnect after onopen WITHOUT state_update does NOT reset retry counter (bounded retry stops)", async () => {
    const fakeTimers = createFakeTimers();
    let ticketCalls = 0;
    const sockets: FakeSocket[] = [];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        ticketCalls += 1;
        return {
          ok: true,
          status: 201,
          data: { ticket: `ticket-1006-${ticketCalls}`, expiresInSeconds: 30 },
        };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      maxReconnectAttempts: 3,
      baseRetryDelayMs: 2_000,
      maxRetryDelayMs: 30_000,
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();

    // Every socket fires onopen then immediately drops with 1006 (no state_update)
    for (let i = 0; i < 10; i++) {
      const current = sockets[sockets.length - 1];
      current.triggerOpen();
      current.triggerClose({ code: 1006 });
      if (!fakeTimers.runNext()) break;
      await flushMicrotasks();
    }

    // 1 initial + 3 bounded retries = 4 sockets total; backoff grew [2000, 4000, 8000]
    assert.equal(sockets.length, 4);
    assert.equal(ticketCalls, 4);
    assert.deepEqual(
      fakeTimers.timers.map((t) => t.delayMs),
      [2_000, 4_000, 8_000]
    );
    assert.equal(fakeTimers.pendingCount(), 0);

    controller.stop();
  });

  it("14. F-30-2: retry counter resets ONLY after valid authenticated state_update message", async () => {
    const fakeTimers = createFakeTimers();
    let ticketCalls = 0;
    const sockets: FakeSocket[] = [];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => {
        ticketCalls += 1;
        return {
          ok: true,
          status: 201,
          data: { ticket: `ticket-reset-${ticketCalls}`, expiresInSeconds: 30 },
        };
      },
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      maxReconnectAttempts: 3,
      baseRetryDelayMs: 2_000,
      maxRetryDelayMs: 30_000,
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();

    // 1st drop (no state_update): delay 2000
    sockets[0].triggerOpen();
    sockets[0].triggerClose({ code: 1006 });
    assert.equal(fakeTimers.timers[0].delayMs, 2_000);
    assert.equal(fakeTimers.runNext(), true);
    await flushMicrotasks();

    // 2nd drop (no state_update): delay 4000
    sockets[1].triggerOpen();
    sockets[1].triggerClose({ code: 1006 });
    assert.equal(fakeTimers.timers[1].delayMs, 4_000);
    assert.equal(fakeTimers.runNext(), true);
    await flushMicrotasks();

    // 3rd socket receives valid state_update -> resets attempts to 0!
    sockets[2].triggerOpen();
    sockets[2].triggerMessage({ type: "state_update", data: { ok: true } });
    sockets[2].triggerClose({ code: 1006 });

    // Next delay must be back to baseRetryDelayMs (2000), proving reset occurred
    assert.equal(fakeTimers.timers[2].delayMs, 2_000);

    controller.stop();
  });

  it("15. F-30-2: stale socket events do NOT corrupt active new socket state", async () => {
    const fakeTimers = createFakeTimers();
    const sockets: FakeSocket[] = [];
    const connectionStates: boolean[] = [];
    const snapshots: unknown[] = [];

    const controller = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => ({
        ok: true,
        status: 201,
        data: { ticket: `ticket-stale-${sockets.length + 1}`, expiresInSeconds: 30 },
      }),
      onStateUpdate: (data) => snapshots.push(data),
      onConnectionChange: (c) => connectionStates.push(c),
      createWebSocket: (url) => {
        const sock = createFakeSocket(url);
        sockets.push(sock);
        return sock;
      },
      scheduleTimer: fakeTimers.scheduleTimer,
      clearTimer: fakeTimers.clearTimer,
    });

    controller.start();
    await flushMicrotasks();
    const staleSocket = sockets[0];
    const staleCloseHandler = staleSocket.onclose;
    const staleErrorHandler = staleSocket.onerror;
    const staleMsgHandler = staleSocket.onmessage;

    // Trigger reconnect to create socket #2
    staleSocket.triggerClose({ code: 1006 });
    assert.equal(fakeTimers.runNext(), true);
    await flushMicrotasks();
    assert.equal(sockets.length, 2);

    const activeSocket = sockets[1];
    activeSocket.triggerOpen();
    activeSocket.triggerMessage({ type: "state_update", data: { seq: 2 } });

    const statesBeforeStale = connectionStates.length;
    const timersBeforeStale = fakeTimers.timers.length;

    // Fire stale handlers captured from socket #1
    staleErrorHandler?.();
    staleMsgHandler?.({
      data: JSON.stringify({ type: "state_update", data: { seq: 999 } }),
    });
    staleCloseHandler?.({ code: 4001 });

    // Active socket state, snapshots, and timers must remain completely unaffected
    assert.equal(connectionStates.length, statesBeforeStale);
    assert.equal(fakeTimers.timers.length, timersBeforeStale);
    assert.deepEqual(snapshots, [{ seq: 2 }]);

    controller.stop();
  });

  it("16. F-30-3: parseJsonApiResponse preserves HTTP status on non-JSON 401/403/429/503 and drives controller policies", async () => {
    // 16A: Non-JSON 401 HTML body preserves status=401 and stops controller without retry
    const html401 = await parseJsonApiResponse<DashboardWsTicketResponse>({
      ok: false,
      status: 401,
      text: async () => "<html><body>401 Unauthorized</body></html>",
    });
    assert.equal(html401.ok, false);
    assert.equal(html401.status, 401);

    const html403 = await parseJsonApiResponse<DashboardWsTicketResponse>({
      ok: false,
      status: 403,
      text: async () => "Forbidden",
    });
    assert.equal(html403.ok, false);
    assert.equal(html403.status, 403);

    const timers401 = createFakeTimers();
    let authCalled401 = 0;
    const ctrl401 = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: async () => html401,
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      onAuthRequired: () => {
        authCalled401 += 1;
      },
      scheduleTimer: timers401.scheduleTimer,
      clearTimer: timers401.clearTimer,
    });
    ctrl401.start();
    await flushMicrotasks();
    assert.equal(authCalled401, 1);
    assert.equal(timers401.timers.length, 0);
    ctrl401.stop();

    // 16B: Non-JSON 429 plain-text body preserves status=429 and triggers 429 rate-limit backoff
    const timers429 = createFakeTimers();
    const ctrl429 = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: () =>
        parseJsonApiResponse<DashboardWsTicketResponse>({
          ok: false,
          status: 429,
          text: async () => "Too Many Requests - Cloudflare",
        }),
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      maxReconnectAttempts: 2,
      rateLimitBaseDelayMs: 10_000,
      rateLimitMaxDelayMs: 60_000,
      scheduleTimer: timers429.scheduleTimer,
      clearTimer: timers429.clearTimer,
    });
    ctrl429.start();
    await flushMicrotasks();
    while (timers429.runNext()) {
      await flushMicrotasks();
    }
    assert.deepEqual(
      timers429.timers.map((t) => t.delayMs),
      [10_000, 20_000]
    );
    ctrl429.stop();

    // 16C: Non-JSON 503 HTML body preserves status=503 and triggers 503 bounded retry
    const timers503 = createFakeTimers();
    const ctrl503 = createDashboardWsController({
      voiceServerUrl: "https://voice.shavq.uz",
      requestTicket: () =>
        parseJsonApiResponse<DashboardWsTicketResponse>({
          ok: false,
          status: 503,
          text: async () => "<html><body>503 Service Unavailable</body></html>",
        }),
      onStateUpdate: () => {},
      onConnectionChange: () => {},
      maxReconnectAttempts: 2,
      baseRetryDelayMs: 2_000,
      maxRetryDelayMs: 30_000,
      scheduleTimer: timers503.scheduleTimer,
      clearTimer: timers503.clearTimer,
    });
    ctrl503.start();
    await flushMicrotasks();
    while (timers503.runNext()) {
      await flushMicrotasks();
    }
    assert.deepEqual(
      timers503.timers.map((t) => t.delayMs),
      [2_000, 4_000]
    );
    ctrl503.stop();

    // 16D: Valid JSON 201 response still parses cleanly
    const valid201 = await parseJsonApiResponse<DashboardWsTicketResponse>({
      ok: true,
      status: 201,
      text: async () => JSON.stringify({ ticket: "tk-valid", expiresInSeconds: 30 }),
    });
    assert.equal(valid201.ok, true);
    assert.equal(valid201.status, 201);
    assert.equal(valid201.data?.ticket, "tk-valid");
  });
});
