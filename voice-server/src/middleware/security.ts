import type { NextFunction, Request, Response } from "express";
import twilio from "twilio";
import { config } from "../config.js";

export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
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
    const key = `${options.keyPrefix}:${clientIp}`;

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

  if (!config.twilio.isConfigured) {
    reqWithSig.twilioSignatureValid = false;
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
      isValid = twilio.validateRequest(
        config.twilio.authToken,
        signature,
        fullUrl,
        params
      );
    } catch {
      isValid = false;
    }
  }

  reqWithSig.twilioSignatureValid = isValid;

  if (config.twilio.enforceSignature && !isValid) {
    res.status(403).json({ error: "Invalid Twilio webhook signature." });
    return;
  }

  next();
}

export async function requireAdminAuth(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const reqWithAuth = req as Request & { adminAuthMode?: string; actorRole?: string };

  // 1. Server-to-server admin API key (when configured)
  const adminKeyHeader = String(req.headers["x-admin-api-key"] ?? "").trim();
  if (config.security.adminApiKey && adminKeyHeader === config.security.adminApiKey) {
    reqWithAuth.adminAuthMode = "api_key";
    reqWithAuth.actorRole = "admin";
    next();
    return;
  }

  // 2. Bearer JWT verified directly against Supabase Auth
  const authHeader = String(req.headers.authorization ?? "").trim();
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (!token) {
      res.status(401).json({ error: "Empty Bearer token." });
      return;
    }

    const apikey = config.supabase.serviceRoleKey || config.supabase.publishableKey;
    if (!config.supabase.url || !apikey) {
      res.status(401).json({
        error: "Bearer JWT received, but server Supabase auth keys are not configured to verify it.",
      });
      return;
    }

    try {
      const verifyResp = await fetch(`${config.supabase.url.replace(/\/$/, "")}/auth/v1/user`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          apikey,
        },
      });
      if (!verifyResp.ok) {
        res.status(401).json({ error: "Invalid or expired Bearer token." });
        return;
      }
      const userJson = (await verifyResp.json()) as {
        user_metadata?: { role?: string };
      };
      const role = String(userJson.user_metadata?.role ?? "student").toLowerCase();
      if (role !== "admin") {
        res.status(403).json({
          error: `Forbidden: role '${role}' cannot perform admin actions.`,
        });
        return;
      }
      reqWithAuth.adminAuthMode = "supabase_jwt";
      reqWithAuth.actorRole = "admin";
      next();
      return;
    } catch {
      res.status(401).json({ error: "Failed to verify Bearer token." });
      return;
    }
  }

  // 3. Explicit role header check (blocks non-admin callers even in demo mode)
  const roleHeader = String(req.headers["x-user-role"] ?? "").trim().toLowerCase();
  if (roleHeader && roleHeader !== "admin") {
    res.status(403).json({
      error: `Forbidden: role '${roleHeader}' cannot perform admin actions.`,
    });
    return;
  }

  // 4. Strict production enforcement
  if (config.security.strictRbac) {
    res.status(401).json({
      error: "Unauthorized: admin Bearer JWT or x-admin-api-key required when STRICT_RBAC=true.",
    });
    return;
  }

  reqWithAuth.adminAuthMode = "demo_open";
  reqWithAuth.actorRole = "demo_admin";
  next();
}