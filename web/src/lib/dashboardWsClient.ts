export interface DashboardWsTicketResponse {
  ticket: string;
  expiresInSeconds?: number;
}

export interface DashboardWsTicketResult {
  ok: boolean;
  status?: number;
  data?: DashboardWsTicketResponse;
  error?: string;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

export interface ParsedApiResponse<T> {
  ok: boolean;
  status?: number;
  data?: T;
  error?: string;
}

export interface DashboardWsCloseEventLike {
  code?: number;
  reason?: string;
}

export interface DashboardWsMessageEventLike {
  data: unknown;
}

export interface DashboardWsLike {
  onopen: (() => void) | null;
  onclose: ((event?: DashboardWsCloseEventLike) => void) | null;
  onerror: (() => void) | null;
  onmessage: ((event: DashboardWsMessageEventLike) => void) | null;
  close: (code?: number, reason?: string) => void;
}

export interface DashboardWsControllerOptions {
  voiceServerUrl: string;
  requestTicket: () => Promise<DashboardWsTicketResult>;
  onStateUpdate: (data: unknown) => void;
  onConnectionChange: (connected: boolean) => void;
  onAuthRequired?: () => void;
  createWebSocket?: (url: string) => DashboardWsLike;
  maxReconnectAttempts?: number;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
  rateLimitBaseDelayMs?: number;
  rateLimitMaxDelayMs?: number;
  scheduleTimer?: (fn: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

export interface DashboardWsController {
  start: () => void;
  stop: () => void;
}

const DEFAULT_MAX_RECONNECT_ATTEMPTS = 5;
const DEFAULT_BASE_RETRY_DELAY_MS = 2_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_RATE_LIMIT_BASE_DELAY_MS = 10_000;
const DEFAULT_RATE_LIMIT_MAX_DELAY_MS = 60_000;

/**
 * Safely parses an HTTP response body as JSON while ALWAYS preserving `resp.status`
 * even when an upstream proxy returns HTML or plain-text error bodies (401/403/429/503).
 * Never logs response bodies.
 */
export async function parseJsonApiResponse<T>(
  resp: FetchResponseLike
): Promise<ParsedApiResponse<T>> {
  const text = await resp.text();
  let json: (T & { error?: string }) | undefined;
  let parseFailed = false;

  if (text) {
    try {
      json = JSON.parse(text) as T & { error?: string };
    } catch {
      parseFailed = true;
    }
  }

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      error: json?.error ?? `HTTP ${resp.status}`,
    };
  }

  if (parseFailed) {
    return {
      ok: false,
      status: resp.status,
      error: "Invalid JSON response",
    };
  }

  return { ok: true, status: resp.status, data: json };
}

/**
 * Builds the authenticated dashboard WebSocket URL using a single-use opaque ticket.
 * Raw JWTs are strictly prohibited in WebSocket URLs.
 */
export function buildDashboardWsUrl(voiceServerUrl: string, ticket: string): string {
  const normalizedTicket = ticket.trim();
  if (!normalizedTicket) {
    throw new Error("Dashboard WebSocket ticket is required");
  }
  const normalizedBase = voiceServerUrl.replace(/\/+$/, "").replace(/^http/i, "ws");
  return `${normalizedBase}/ws/dashboard?ticket=${encodeURIComponent(normalizedTicket)}`;
}

function computeBoundedBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number
): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

/**
 * Manages the dashboard WebSocket lifecycle using single-use opaque tickets
 * fetched from POST /api/auth/ws-ticket.
 *
 * Security & protocol invariants:
 * - Fetches a fresh single-use ticket for every initial connection and every reconnect.
 * - Never persists tickets to localStorage/sessionStorage/cookies or long-lived state.
 * - Never logs tickets or JWTs to console or error strings.
 * - Resets retry counter ONLY after receiving a valid `state_update` message from the
 *   server (proving async backend WS authentication succeeded), NOT on `onopen`.
 * - Stops immediately and invokes `onAuthRequired()` on HTTP 401/403 or WS close 4001
 *   (backend `/ws/dashboard` auth/ticket/inactive-actor rejection).
 * - Stops immediately (fail-closed, without conflating with 4001) on WS close 4003
 *   (forbidden close code used on `/ws`, not `/ws/dashboard`).
 * - Uses bounded exponential backoff on 429, 503, network errors, and 1006 disconnects.
 */
export function createDashboardWsController(
  options: DashboardWsControllerOptions
): DashboardWsController {
  const {
    voiceServerUrl,
    requestTicket,
    onStateUpdate,
    onConnectionChange,
    onAuthRequired,
    createWebSocket = (url: string) => new WebSocket(url) as unknown as DashboardWsLike,
    maxReconnectAttempts = DEFAULT_MAX_RECONNECT_ATTEMPTS,
    baseRetryDelayMs = DEFAULT_BASE_RETRY_DELAY_MS,
    maxRetryDelayMs = DEFAULT_MAX_RETRY_DELAY_MS,
    rateLimitBaseDelayMs = DEFAULT_RATE_LIMIT_BASE_DELAY_MS,
    rateLimitMaxDelayMs = DEFAULT_RATE_LIMIT_MAX_DELAY_MS,
    scheduleTimer = (fn, delayMs) => setTimeout(fn, delayMs),
    clearTimer = (id) => clearTimeout(id),
  } = options;

  let active = false;
  let generation = 0;
  let ws: DashboardWsLike | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimer(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const detachAndCloseSocket = () => {
    if (!ws) return;
    const current = ws;
    ws = null;
    current.onopen = null;
    current.onclose = null;
    current.onerror = null;
    current.onmessage = null;
    try {
      current.close();
    } catch {
      // Ignore close errors during teardown
    }
  };

  const scheduleReconnect = (delayMs: number, expectedGen: number) => {
    if (!active || generation !== expectedGen) return;
    clearReconnectTimer();
    reconnectTimer = scheduleTimer(() => {
      reconnectTimer = null;
      if (!active || generation !== expectedGen) return;
      void connect(expectedGen);
    }, delayMs);
  };

  const handleTransientFailure = (
    expectedGen: number,
    baseMs: number,
    maxMs: number
  ) => {
    if (!active || generation !== expectedGen) return;
    onConnectionChange(false);
    attempts += 1;
    if (attempts > maxReconnectAttempts) {
      return;
    }
    const delayMs = computeBoundedBackoffMs(attempts, baseMs, maxMs);
    scheduleReconnect(delayMs, expectedGen);
  };

  const connect = async (expectedGen: number): Promise<void> => {
    if (!active || generation !== expectedGen) return;
    clearReconnectTimer();
    detachAndCloseSocket();

    let ticketResult: DashboardWsTicketResult;
    try {
      ticketResult = await requestTicket();
    } catch {
      handleTransientFailure(expectedGen, baseRetryDelayMs, maxRetryDelayMs);
      return;
    }

    if (!active || generation !== expectedGen) {
      return;
    }

    const opaqueTicket = ticketResult.data?.ticket?.trim() ?? "";
    if (!ticketResult.ok || !opaqueTicket) {
      const status = ticketResult.status;
      if (status === 401 || status === 403) {
        onConnectionChange(false);
        onAuthRequired?.();
        return;
      }
      if (status === 429) {
        handleTransientFailure(
          expectedGen,
          rateLimitBaseDelayMs,
          rateLimitMaxDelayMs
        );
        return;
      }
      handleTransientFailure(expectedGen, baseRetryDelayMs, maxRetryDelayMs);
      return;
    }

    let socketUrl: string;
    try {
      socketUrl = buildDashboardWsUrl(voiceServerUrl, opaqueTicket);
    } catch {
      onConnectionChange(false);
      return;
    }

    let socket: DashboardWsLike;
    try {
      socket = createWebSocket(socketUrl);
    } catch {
      handleTransientFailure(expectedGen, baseRetryDelayMs, maxRetryDelayMs);
      return;
    }

    if (!active || generation !== expectedGen) {
      try {
        socket.close();
      } catch {
        // Ignore close errors
      }
      return;
    }

    ws = socket;

    socket.onopen = () => {
      if (!active || generation !== expectedGen || ws !== socket) return;
      // Do NOT reset `attempts` here: backend /ws/dashboard authenticates the ticket
      // asynchronously after HTTP 101 Upgrade and may still close with 4001.
      // `attempts` is reset only once a valid `state_update` message is received.
      onConnectionChange(true);
    };

    socket.onerror = () => {
      if (!active || generation !== expectedGen || ws !== socket) return;
      onConnectionChange(false);
    };

    socket.onclose = (event?: DashboardWsCloseEventLike) => {
      if (!active || generation !== expectedGen || ws !== socket) return;
      ws = null;
      onConnectionChange(false);

      // 4001: /ws/dashboard auth/ticket/inactive-actor rejection — stop immediately
      // and notify caller for re-auth (never retry in a loop).
      if (event?.code === 4001) {
        onAuthRequired?.();
        return;
      }

      // 4003: Forbidden close code (used on /ws voice endpoint, not /ws/dashboard).
      // Fail-closed by stopping reconnects without conflating with 4001 auth flow.
      if (event?.code === 4003) {
        return;
      }

      attempts += 1;
      if (attempts <= maxReconnectAttempts) {
        const delayMs = computeBoundedBackoffMs(
          attempts,
          baseRetryDelayMs,
          maxRetryDelayMs
        );
        scheduleReconnect(delayMs, expectedGen);
      }
    };

    socket.onmessage = (event: DashboardWsMessageEventLike) => {
      if (!active || generation !== expectedGen || ws !== socket) return;
      try {
        const parsed = JSON.parse(String(event.data)) as {
          type?: string;
          data?: unknown;
        };
        if (parsed.type === "state_update" && parsed.data !== undefined) {
          // Server sends `state_update` immediately after successful WS authentication.
          attempts = 0;
          onConnectionChange(true);
          onStateUpdate(parsed.data);
        }
      } catch {
        // Ignore malformed messages without logging sensitive payloads
      }
    };
  };

  return {
    start() {
      if (active) return;
      active = true;
      attempts = 0;
      generation += 1;
      void connect(generation);
    },
    stop() {
      active = false;
      generation += 1;
      clearReconnectTimer();
      detachAndCloseSocket();
    },
  };
}
