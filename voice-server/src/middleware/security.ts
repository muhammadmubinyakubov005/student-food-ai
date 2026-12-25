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