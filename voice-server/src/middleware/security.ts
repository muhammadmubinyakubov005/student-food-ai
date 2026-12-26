import crypto from "node:crypto";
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

const VALID_ROLES = new Set<AuthRole>(["student", "courier", "restaurant", "admin"]);

function timingSafeEqualStr(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function isAdminApiKeyValid(providedKey: string): boolean {
  const expected = (process.env.ADMIN_API_KEY ?? config.security.adminApiKey).trim();
  const candidate = providedKey.trim();
  if (!expected || !candidate) return false;
  return timingSafeEqualStr(candidate, expected);
}

/**
 * Default JWT verifier: verifies Bearer token directly against Supabase Auth,
 * then resolves the authoritative role & active flag from public.users using
 * the server-side service role client. NEVER trusts user_metadata.role.
 */
export async function verifySupabaseJwt(token: string): Promise<AuthActor | null> {
  const cleanToken = token.trim();
  if (!cleanToken) return null;

  const apikey = config.supabase.serviceRoleKey || config.supabase.publishableKey;
  if (!config.supabase.url || !apikey) return null;

  try {
    const verifyResp = await fetch(`${config.supabase.url.replace(/\/$/, "")}/auth/v1/user`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${cleanToken}`,
        apikey,
      },
    });
    if (!verifyResp.ok) return null;

    const userJson = (await verifyResp.json()) as {
      id?: string;
      email?: string;
      user_metadata?: { full_name?: string };
    };
    const authUserId = String(userJson.id ?? "").trim();
    if (!authUserId) return null;

    // Prefer direct PostgreSQL lookup when DATABASE_URL is configured
    if (isPgConfigured()) {
      const pgActor = await pgRepo.resolveActorByAuthUid(authUserId);
      if (pgActor) return pgActor;
    }

    const sbAdmin = getSupabaseAdmin();
    if (sbAdmin) {
      const { data: profile, error } = await sbAdmin
        .from("users")
        .select("id, role, is_active, email, full_name")
        .eq("auth_user_id", authUserId)
        .maybeSingle();

      if (error) {
        console.warn(`[Auth] public.users lookup failed for ${authUserId}: ${error.message}`);
        return null;
      }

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

    // Authenticated user without a public.users row yet defaults strictly to "student"
    return {
      authenticated: true,
      authUserId,
      email: String(userJson.email ?? ""),
      fullName: String(userJson.user_metadata?.full_name ?? "Student"),
      role: "student",
      isActive: true,
      authMode: "supabase_jwt",
    };
  } catch {
    return null;
  }
}

let activeTokenVerifier: TokenVerifier = verifySupabaseJwt;

export function setTokenVerifierForTest(verifier: TokenVerifier | null): void {
  activeTokenVerifier = verifier ?? verifySupabaseJwt;
}

export function extractBearerToken(authHeader?: string | string[]): string {
  const raw = Array.isArray(authHeader) ? authHeader[0] ?? "" : String(authHeader ?? "");
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) return "";
  return trimmed.slice(7).trim();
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
  const actor = await activeTokenVerifier(cleanToken);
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
    .catch(() => {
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
      .catch(() => {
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

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  keyPrefix: string;
  keyByUser?: boolean;
}) {
  const buckets = new Map<string, RateBucket>();

  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const clientIp =
      req.ip ||
      String(req.headers["x-forwarded-for"] ?? "")
        .split(",")[0]
        .trim() ||
      "unknown";
    const actor = (req as Request & { actor?: AuthActor }).actor;
    const identity =
      options.keyByUser && actor?.authenticated && actor.authUserId
        ? `u:${actor.authUserId}`
        : `ip:${clientIp}`;
    const key = `${options.keyPrefix}:${identity}`;

    let bucket = buckets.get(key);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }

    if (buckets.size > 1000) {
      for (const [k, v] of buckets.entries()) {
        if (now >= v.resetAt) {
          buckets.delete(k);
        }
      }
    }

    bucket.count += 1;
    const remaining = Math.max(0, options.max - bucket.count);
    res.setHeader("X-RateLimit-Limit", String(options.max));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (bucket.count > options.max) {
      res.status(429).json({
        error: "Too many requests. Please slow down and try again shortly.",
      });
      return;
    }

    next();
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
