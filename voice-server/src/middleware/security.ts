import crypto from "node:crypto";
import net from "node:net";
import type { NextFunction, Request, Response } from "express";
import twilio from "twilio";
import { config, getWsSigningSecret, isProductionEnv, isTwilioSignatureEnforced } from "../config.js";
import { getSupabaseAdmin } from "../supabaseClient.js";
import { isPgConfigured } from "../db/pool.js";
import { pgRepo } from "../db/repository.js";

export type AuthRole = "anon" | "student" | "courier" | "restaurant" | "admin";

export interface AuthActor {
  authenticated: boolean;
  authUserId?: string;
  userId?: string;
  email?: string;
  fullName?: string;
  role: AuthRole;
  isActive: boolean;
  authMode?: "api_key" | "supabase_jwt" | "anon";
}

export const ANON_ACTOR: AuthActor = {
  authenticated: false,
  role: "anon",
  isActive: false,
  authMode: "anon",
};

export type TokenVerifier = (token: string) => Promise<AuthActor | null>;

export const AUTH_FETCH_TIMEOUT_MS = 5_000;

export class AuthProviderUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "AUTH_PROVIDER_UNAVAILABLE";
  constructor(message = "Authentication service temporarily unavailable.") {
    super(message);
    this.name = "AuthProviderUnavailableError";
  }
}

export class WsTicketCapacityError extends Error {
  readonly statusCode = 503;
  readonly code = "WS_TICKET_CAPACITY_EXCEEDED";
  constructor(message = "WebSocket ticket service is temporarily at capacity.") {
    super(message);
    this.name = "WsTicketCapacityError";
  }
}

const VALID_ROLES = new Set<AuthRole>(["student", "courier", "restaurant", "admin"]);

function timingSafeEqualStr(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isAdminApiKeyValid(providedKey: string): boolean {
  const expected = (process.env.ADMIN_API_KEY?.trim() || config.security.adminApiKey).trim();
  const candidate = providedKey.trim();
  if (!expected || !candidate) return false;
  return timingSafeEqualStr(candidate, expected);
}

/**
 * Default JWT verifier: verifies Bearer token directly against Supabase Auth,
 * then resolves the authoritative role & active flag from public.users using
 * the server-side service role client. NEVER trusts user_metadata.role.
 *
 * Enforces a strict 5000ms fetch timeout and fails closed (503) if the Auth
 * provider is unavailable or times out, rather than downgrading to ANON_ACTOR.
 */
export async function verifySupabaseJwt(
  token: string,
  timeoutMs = AUTH_FETCH_TIMEOUT_MS
): Promise<AuthActor | null> {
  const cleanToken = token.trim();
  if (!cleanToken) return null;

  const supabaseUrl = (process.env.SUPABASE_URL?.trim() || config.supabase.url).trim();
  const apikey = (
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    config.supabase.serviceRoleKey ||
    process.env.SUPABASE_PUBLISHABLE_KEY?.trim() ||
    process.env.SUPABASE_ANON_KEY?.trim() ||
    config.supabase.publishableKey ||
    ""
  ).trim();
  if (!supabaseUrl || !apikey) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));

  try {
    let verifyResp: globalThis.Response;
    try {
      verifyResp = await fetch(`${supabaseUrl.replace(/\/$/, "")}/auth/v1/user`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${cleanToken}`,
          apikey,
        },
        signal: controller.signal,
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "AbortError" || name === "TimeoutError") {
        throw new AuthProviderUnavailableError("Authentication provider request timed out.");
      }
      throw new AuthProviderUnavailableError("Authentication provider unreachable.");
    }

    if (verifyResp.status === 401 || verifyResp.status === 403) {
      return null;
    }
    if (!verifyResp.ok) {
      if (verifyResp.status >= 500 || verifyResp.status === 429) {
        throw new AuthProviderUnavailableError(
          `Authentication provider unavailable (HTTP ${verifyResp.status}).`
        );
      }
      return null;
    }

    let userJson: {
      id?: string;
      email?: string;
      user_metadata?: { full_name?: string };
    };
    try {
      userJson = (await verifyResp.json()) as {
        id?: string;
        email?: string;
        user_metadata?: { full_name?: string };
      };
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (controller.signal.aborted || name === "AbortError" || name === "TimeoutError") {
        throw new AuthProviderUnavailableError("Authentication provider response body timed out.");
      }
      if (err instanceof SyntaxError) {
        throw new AuthProviderUnavailableError("Authentication provider returned invalid JSON payload.");
      }
      throw new AuthProviderUnavailableError("Authentication provider response stream failed.");
    }
    const authUserId = String(userJson.id ?? "").trim();
    if (!authUserId) return null;

    let profileLookupSucceeded = false;

    // Prefer direct PostgreSQL lookup when DATABASE_URL is configured
    if (isPgConfigured()) {
      let pgActor: AuthActor | null;
      try {
        pgActor = await pgRepo.resolveActorByAuthUid(authUserId);
      } catch (err) {
        if (err instanceof AuthProviderUnavailableError) throw err;
        throw new AuthProviderUnavailableError("User profile lookup unavailable.");
      }
      profileLookupSucceeded = true;
      if (pgActor) return pgActor;
    }

    const sbAdmin = getSupabaseAdmin();
    if (sbAdmin) {
      let profile: {
        id: unknown;
        role?: unknown;
        is_active?: unknown;
        email?: unknown;
        full_name?: unknown;
      } | null = null;
      let lookupError: { message?: string } | null = null;
      try {
        const res = await sbAdmin
          .from("users")
          .select("id, role, is_active, email, full_name")
          .eq("auth_user_id", authUserId)
          .maybeSingle();
        profile = res.data;
        lookupError = res.error;
      } catch (err) {
        if (err instanceof AuthProviderUnavailableError) throw err;
        throw new AuthProviderUnavailableError("User profile lookup unavailable.");
      }

      if (lookupError) {
        console.warn(
          `[Auth] public.users lookup failed for ${authUserId}: ${lookupError.message ?? "unknown error"}`
        );
        throw new AuthProviderUnavailableError("User profile lookup unavailable.");
      }

      profileLookupSucceeded = true;
      if (profile) {
        const rawRole = String(profile.role ?? "student").toLowerCase() as AuthRole;
        const safeRole: AuthRole = VALID_ROLES.has(rawRole) ? rawRole : "student";
        return {
          authenticated: true,
          authUserId,
          userId: String(profile.id),
          email: String(profile.email ?? userJson.email ?? ""),
          fullName: String(profile.full_name ?? userJson.user_metadata?.full_name ?? "Student"),
          role: safeRole,
          isActive: Boolean(profile.is_active),
          authMode: "supabase_jwt",
        };
      }
    }

    // Fail-closed: NEVER synthesize an active student actor if no profile provider was queried
    if (!profileLookupSucceeded) {
      throw new AuthProviderUnavailableError("User profile lookup provider is not configured.");
    }

    // Authenticated user without a public.users row yet (verified by provider lookup) defaults strictly to "student"
    return {
      authenticated: true,
      authUserId,
      email: String(userJson.email ?? ""),
      fullName: String(userJson.user_metadata?.full_name ?? "Student"),
      role: "student",
      isActive: true,
      authMode: "supabase_jwt",
    };
  } finally {
    clearTimeout(timer);
  }
}

let activeTokenVerifier: TokenVerifier = verifySupabaseJwt;

export function setTokenVerifierForTest(verifier: TokenVerifier | null): void {
  if (isProductionEnv() && verifier !== null) {
    throw new Error("FATAL: setTokenVerifierForTest() is strictly forbidden in production.");
  }
  activeTokenVerifier = verifier ?? verifySupabaseJwt;
}

export function extractBearerToken(authHeader?: string | string[]): string {
  const raw = Array.isArray(authHeader) ? authHeader[0] ?? "" : String(authHeader ?? "");
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return "";
  return trimmed.slice(7).trim();
}

// ----------------------------------------------------------------------------
// Single-Use, Short-Lived Dashboard WebSocket Tickets (no JWT in URL query)
// ----------------------------------------------------------------------------
interface DashboardWsTicketEntry {
  actor: AuthActor;
  expiresAt: number;
}

const dashboardWsTickets = new Map<string, DashboardWsTicketEntry>();
export const DASHBOARD_WS_TICKET_TTL_MS = 30_000;
export const MAX_DASHBOARD_WS_TICKETS = 2_000;

export function clearDashboardWsTicketsForTest(): void {
  if (isProductionEnv()) {
    throw new Error("FATAL: clearDashboardWsTicketsForTest() is forbidden in production.");
  }
  dashboardWsTickets.clear();
}

export function issueDashboardWsTicket(
  actor: AuthActor,
  ttlMs = DASHBOARD_WS_TICKET_TTL_MS,
  maxTickets = MAX_DASHBOARD_WS_TICKETS
): { ticket: string; expiresInSeconds: number } {
  const now = Date.now();
  // Always prune expired tickets before enforcing the hard cap
  for (const [k, v] of dashboardWsTickets.entries()) {
    if (now >= v.expiresAt) dashboardWsTickets.delete(k);
  }
  // Fail-closed when active ticket capacity is full (never evict active tickets)
  if (dashboardWsTickets.size >= maxTickets) {
    throw new WsTicketCapacityError();
  }
  const ticket = crypto.randomBytes(24).toString("base64url");
  const safeTtlMs = Math.max(10, Math.min(60_000, ttlMs));
  dashboardWsTickets.set(ticket, { actor, expiresAt: now + safeTtlMs });
  return { ticket, expiresInSeconds: Math.ceil(safeTtlMs / 1000) };
}

export function consumeDashboardWsTicket(ticket: string): AuthActor | null {
  const clean = ticket.trim();
  if (!clean) return null;
  const entry = dashboardWsTickets.get(clean);
  if (!entry) return null;
  // Strictly single-use: delete immediately before returning
  dashboardWsTickets.delete(clean);
  if (Date.now() >= entry.expiresAt) return null;
  return entry.actor;
}

export async function resolveActorFromToken(
  token: string,
  adminApiKeyHeader?: string
): Promise<AuthActor> {
  if (adminApiKeyHeader && isAdminApiKeyValid(adminApiKeyHeader)) {
    return {
      authenticated: true,
      authUserId: "server-admin-key",
      fullName: "Platform Admin API",
      role: "admin",
      isActive: true,
      authMode: "api_key",
    };
  }
  const cleanToken = token.trim();
  if (!cleanToken) return ANON_ACTOR;
  // Defense-in-depth: production ALWAYS uses verifySupabaseJwt regardless of module state
  const verifier = isProductionEnv() ? verifySupabaseJwt : activeTokenVerifier;
  const actor = await verifier(cleanToken);
  return actor ?? ANON_ACTOR;
}

export async function resolveActorFromRequest(req: Request): Promise<AuthActor> {
  const reqWithActor = req as Request & { actor?: AuthActor };
  if (reqWithActor.actor) return reqWithActor.actor;

  const adminKeyHeader = String(req.headers["x-admin-api-key"] ?? "").trim();
  const bearer = extractBearerToken(req.headers.authorization);
  const actor = await resolveActorFromToken(bearer, adminKeyHeader);
  reqWithActor.actor = actor;
  return actor;
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  void resolveActorFromRequest(req)
    .then((actor) => {
      if (!actor.authenticated) {
        res.status(401).json({ error: "Unauthorized: valid Bearer JWT required." });
        return;
      }
      if (!actor.isActive) {
        res.status(403).json({ error: "Forbidden: account is inactive." });
        return;
      }
      next();
    })
    .catch((err) => {
      if (err instanceof AuthProviderUnavailableError) {
        res.status(503).json({ error: err.message, code: err.code });
        return;
      }
      res.status(401).json({ error: "Authentication failed." });
    });
}

export function requireRoles(...allowedRoles: AuthRole[]) {
  const roleSet = new Set<AuthRole>(allowedRoles);
  return (req: Request, res: Response, next: NextFunction): void => {
    void resolveActorFromRequest(req)
      .then((actor) => {
        if (!actor.authenticated) {
          res.status(401).json({ error: "Unauthorized: valid Bearer JWT or admin API key required." });
          return;
        }
        if (!actor.isActive) {
          res.status(403).json({ error: "Forbidden: account is inactive." });
          return;
        }
        if (!roleSet.has(actor.role)) {
          res.status(403).json({
            error: `Forbidden: role '${actor.role}' cannot access this endpoint.`,
          });
          return;
        }
        next();
      })
      .catch((err) => {
        if (err instanceof AuthProviderUnavailableError) {
          res.status(503).json({ error: err.message, code: err.code });
          return;
        }
        res.status(401).json({ error: "Authentication failed." });
      });
  };
}

/**
 * Fail-closed Admin guard: NO demo_open mode, NO x-user-role trust.
 * Accepts only timing-safe x-admin-api-key or verified Supabase JWT whose
 * public.users row has role='admin' AND is_active=true.
 */
export const requireAdminAuth = requireRoles("admin");

// ----------------------------------------------------------------------------
// HMAC-SHA256 Signed Short-Lived Tokens for Voice WebSocket (/ws)
// ----------------------------------------------------------------------------
export function signVoiceWsToken(role: string, lang: string, ttlSec = 300): string {
  const safeRole = ["restaurant", "student", "courier", "safety_check"].includes(role)
    ? role
    : "restaurant";
  const safeLang = lang === "uz" ? "uz" : "en";
  const exp = Math.floor(Date.now() / 1000) + Math.max(30, Math.min(3600, ttlSec));
  const payload = Buffer.from(JSON.stringify({ r: safeRole, l: safeLang, exp }), "utf8").toString(
    "base64url"
  );
  const sig = crypto
    .createHmac("sha256", getWsSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyVoiceWsToken(token: string): {
  valid: boolean;
  role?: "restaurant" | "student" | "courier" | "safety_check";
  lang?: "uz" | "en";
  error?: string;
} {
  const clean = token.trim();
  if (!clean || !clean.includes(".")) {
    return { valid: false, error: "Missing or malformed voice token." };
  }
  const parts = clean.split(".");
  if (parts.length !== 2) {
    return { valid: false, error: "Malformed voice token." };
  }
  const [payloadB64, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getWsSigningSecret())
    .update(payloadB64)
    .digest("base64url");

  if (!timingSafeEqualStr(providedSig, expectedSig)) {
    return { valid: false, error: "Invalid voice token signature." };
  }

  try {
    const decoded = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
      r?: string;
      l?: string;
      exp?: number;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (!decoded.exp || decoded.exp < nowSec) {
      return { valid: false, error: "Voice token expired." };
    }
    const role = ["restaurant", "student", "courier", "safety_check"].includes(String(decoded.r))
      ? (decoded.r as "restaurant" | "student" | "courier" | "safety_check")
      : "restaurant";
    const lang = decoded.l === "uz" ? "uz" : "en";
    return { valid: true, role, lang };
  } catch {
    return { valid: false, error: "Invalid voice token payload." };
  }
}

// ----------------------------------------------------------------------------
// Headers, Rate Limiting & Twilio Webhook Signature Verification
// ----------------------------------------------------------------------------
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (isProductionEnv()) {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  next();
}

export const MAX_RATE_LIMIT_BUCKETS = 10_000;
export const RATE_LIMIT_PRUNE_INTERVAL_MS = 5_000;

export class RateLimitCapacityError extends Error {
  readonly statusCode = 503;
  readonly code = "RATE_LIMIT_CAPACITY_EXCEEDED";
  constructor(message = "Rate limiter capacity exceeded.") {
    super(message);
    this.name = "RateLimitCapacityError";
  }
}

export interface RateBucket {
  count: number;
  resetAt: number;
}

export interface RateLimitStore {
  increment(key: string, windowMs: number, now: number): RateBucket;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  private readonly buckets = new Map<string, RateBucket>();
  private readonly maxBuckets: number;
  private readonly pruneIntervalMs: number;
  private lastPruneAt = 0;
  private pruneRuns = 0;

  constructor(
    maxBuckets = MAX_RATE_LIMIT_BUCKETS,
    pruneIntervalMs = RATE_LIMIT_PRUNE_INTERVAL_MS
  ) {
    this.maxBuckets = Math.max(1, maxBuckets);
    this.pruneIntervalMs = Math.max(1, pruneIntervalMs);
  }

  get size(): number {
    return this.buckets.size;
  }

  get pruneCount(): number {
    return this.pruneRuns;
  }

  private pruneExpired(now: number): void {
    this.lastPruneAt = now;
    this.pruneRuns += 1;
    for (const [k, v] of this.buckets.entries()) {
      if (now >= v.resetAt) {
        this.buckets.delete(k);
      }
    }
  }

  increment(key: string, windowMs: number, now: number): RateBucket {
    if (this.buckets.size > 0 && now - this.lastPruneAt >= this.pruneIntervalMs) {
      this.pruneExpired(now);
    }

    const existing = this.buckets.get(key);
    if (existing) {
      if (now >= existing.resetAt) {
        existing.count = 1;
        existing.resetAt = now + windowMs;
        return existing;
      }
      existing.count += 1;
      return existing;
    }

    if (this.buckets.size >= this.maxBuckets) {
      // Throttled prune already ran at top of increment() if pruneIntervalMs elapsed.
      // Fail-closed in O(1) without evicting active buckets or scanning Map on every flood request.
      throw new RateLimitCapacityError();
    }

    const bucket: RateBucket = { count: 1, resetAt: now + windowMs };
    this.buckets.set(key, bucket);
    return bucket;
  }
}

/**
 * Normalizes IPv4, IPv6, and IPv4-mapped IPv6 (`::ffff:a.b.c.d`) addresses into a
 * canonical rate-limit key using Node.js `net.isIP`. Invalid or empty inputs map to `"unknown"`.
 */
export function normalizeIp(rawIp: string): string {
  let clean = rawIp.trim();
  if (!clean) return "unknown";

  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1).trim();
  }
  const zoneIdx = clean.indexOf("%");
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  clean = clean.toLowerCase();

  if (clean.startsWith("::ffff:")) {
    const mappedV4 = clean.slice(7);
    if (net.isIP(mappedV4) === 4) {
      return mappedV4;
    }
  }

  return net.isIP(clean) !== 0 ? clean : "unknown";
}

/**
 * Resolves the client IP strictly from Express's `req.ip` (which honors `app.get("trust proxy")`)
 * or the underlying TCP socket address. Never reads raw `X-Forwarded-For` directly so spoofed
 * proxy headers cannot bypass IP rate limits.
 */
export function resolveClientIp(req: Request): string {
  const raw = req.ip || req.socket?.remoteAddress || "";
  return normalizeIp(raw);
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  keyPrefix: string;
  keyByUser?: boolean;
  store?: RateLimitStore;
}) {
  const store: RateLimitStore = options.store ?? new InMemoryRateLimitStore();

  return (req: Request, res: Response, next: NextFunction): void => {
    try {
      const now = Date.now();
      const clientIp = resolveClientIp(req);
      const actor = (req as Request & { actor?: AuthActor }).actor;
      const identity =
        options.keyByUser && actor?.authenticated && actor.authUserId
          ? `u:${actor.authUserId}`
          : `ip:${clientIp}`;
      const key = `${options.keyPrefix}:${identity}`;

      const bucket = store.increment(key, options.windowMs, now);
      const remaining = Math.max(0, options.max - bucket.count);
      res.setHeader("X-RateLimit-Limit", String(options.max));
      res.setHeader("X-RateLimit-Remaining", String(remaining));

      if (bucket.count > options.max) {
        const retryAfterSeconds = Math.max(
          1,
          Math.ceil((bucket.resetAt - now) / 1000)
        );
        res.setHeader("Retry-After", String(retryAfterSeconds));
        res.status(429).json({
          error: "Too many requests. Please slow down and try again shortly.",
        });
        return;
      }

      next();
    } catch (err) {
      if (err instanceof RateLimitCapacityError) {
        res.status(503).json({
          error: "Rate limiter capacity temporarily exceeded.",
          code: err.code,
        });
        return;
      }
      // Fail-closed: never allow requests to bypass rate limiting on limiter failure
      res.status(503).json({
        error: "Rate limiter temporarily unavailable.",
        code: "RATE_LIMITER_UNAVAILABLE",
      });
    }
  };
}

export function twilioSignatureMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const reqWithSig = req as Request & { twilioSignatureValid?: boolean };
  const enforce = isTwilioSignatureEnforced();
  const authToken = (process.env.TWILIO_AUTH_TOKEN ?? config.twilio.authToken).trim();

  if (!authToken) {
    reqWithSig.twilioSignatureValid = false;
    if (enforce) {
      res.status(503).json({
        error: "Twilio webhook verification is required but TWILIO_AUTH_TOKEN is not configured.",
      });
      return;
    }
    next();
    return;
  }

  const signature = String(req.headers["x-twilio-signature"] ?? "");
  const fullUrl = `${config.publicUrl}${req.originalUrl}`;
  const params =
    req.body && typeof req.body === "object" ? (req.body as Record<string, string>) : {};

  let isValid = false;
  if (signature) {
    try {
      isValid = twilio.validateRequest(authToken, signature, fullUrl, params);
    } catch {
      isValid = false;
    }
  }

  reqWithSig.twilioSignatureValid = isValid;

  if (enforce && !isValid) {
    res.status(403).json({ error: "Invalid Twilio webhook signature." });
    return;
  }

  next();
}
