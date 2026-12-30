import crypto from "node:crypto";

// ============================================================================
// Typed Environment Configuration — voice-server
// Keep all secrets strictly on the server (never expose to browser clients).
// ============================================================================

const port = Number((process.env.PORT ?? "8080").trim()) || 8080;
const publicUrl = (process.env.PUBLIC_URL ?? `http://localhost:${port}`).trim().replace(/\/$/, "");
const geminiApiKey = (process.env.GEMINI_API_KEY ?? "").trim();
const geminiModel = (process.env.GEMINI_MODEL ?? "gemini-3.5-flash-lite").trim() || "gemini-3.5-flash-lite";
const geminiTtsModel =
  (process.env.GEMINI_TTS_MODEL ?? "gemini-3.8-flash-lite-tts").trim() ||
  "gemini-3.8-flash-lite-tts";
const geminiTtsVoice = (process.env.GEMINI_TTS_VOICE ?? "Sulafat").trim() || "Sulafat";
const twilioAccountSid = (process.env.TWILIO_ACCOUNT_SID ?? "").trim();
const twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN ?? "").trim();
const twilioPhoneNumber = (process.env.TWILIO_PHONE_NUMBER ?? "").trim();
const twilioEnforceSignature =
  (process.env.TWILIO_ENFORCE_SIGNATURE ?? "").trim().toLowerCase() === "true";
const supabaseUrl = (process.env.SUPABASE_URL ?? "").trim();
const supabaseServiceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
const databaseUrl = (process.env.DATABASE_URL ?? "").trim();
const supabasePublishableKey = (
  process.env.SUPABASE_PUBLISHABLE_KEY ??
  process.env.SUPABASE_ANON_KEY ??
  ""
).trim();
const adminApiKey = (process.env.ADMIN_API_KEY ?? "").trim();
const fallbackDevWsSecret = crypto.randomBytes(32).toString("hex");
const wsSigningSecret =
  (process.env.WS_SIGNING_SECRET ?? twilioAuthToken).trim() || fallbackDevWsSecret;

const defaultProdCorsOrigins = ["https://student-food-ai.vercel.app"];
const defaultDevCorsOrigins = [
  "https://student-food-ai.vercel.app",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];
const extraCorsOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map((o) => o.trim().replace(/\/$/, ""))
  .filter(Boolean);
const corsOrigins = Array.from(new Set([...defaultDevCorsOrigins, ...extraCorsOrigins]));

export const config = {
  port,
  publicUrl,
  wsUrl: publicUrl.replace(/^http/, "ws"),
  corsOrigins,
  geminiApiKey,
  geminiModel,
  geminiTtsModel,
  geminiTtsVoice,
  security: {
    strictRbac: true,
    adminApiKey,
    wsSigningSecret,
  },
  twilio: {
    accountSid: twilioAccountSid,
    authToken: twilioAuthToken,
    phoneNumber: twilioPhoneNumber,
    enforceSignature: twilioEnforceSignature,
    isConfigured: Boolean(twilioAccountSid && twilioAuthToken && twilioPhoneNumber),
  },
  supabase: {
    url: supabaseUrl,
    serviceRoleKey: supabaseServiceRoleKey,
    publishableKey: supabasePublishableKey,
    isConfigured: Boolean(supabaseUrl && supabaseServiceRoleKey),
  },
  db: {
    databaseUrl,
    isConfigured: Boolean(databaseUrl),
  },
  payments: {
    paymeTestKey: (process.env.PAYME_MERCHANT_KEY ?? process.env.PAYME_TEST_KEY ?? "").trim(),
    paymeEnforceAuth: (process.env.PAYME_ENFORCE_AUTH ?? "").trim().toLowerCase() === "true",
    clickTestSecret: (process.env.CLICK_SECRET_KEY ?? process.env.CLICK_TEST_SECRET ?? "").trim(),
    clickEnforceSignature:
      (process.env.CLICK_ENFORCE_SIGNATURE ?? "").trim().toLowerCase() === "true",
    manualCardNumber: (process.env.MANUAL_CARD_NUMBER ?? "").trim(),
    manualCardHolder: (process.env.MANUAL_CARD_HOLDER ?? "SHAVQ PLATFORM").trim() || "SHAVQ PLATFORM",
    manualCardBank: (process.env.MANUAL_CARD_BANK ?? "Uzcard / Humo").trim() || "Uzcard / Humo",
    manualPaymentDeadlineMinutes: Math.max(
      5,
      Math.min(60, Number((process.env.MANUAL_PAYMENT_DEADLINE_MINUTES ?? "15").trim()) || 15)
    ),
  },
} as const;

export function isProductionEnv(): boolean {
  return (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
}

export function getCorsOrigins(): string[] {
  const base = isProductionEnv() ? defaultProdCorsOrigins : defaultDevCorsOrigins;
  const extras = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return Array.from(new Set([...base, ...extras]));
}

export function isTwilioSignatureEnforced(): boolean {
  return (
    isProductionEnv() ||
    (process.env.TWILIO_ENFORCE_SIGNATURE ?? "").trim().toLowerCase() === "true"
  );
}

export function getWsSigningSecret(): string {
  const configured = (process.env.WS_SIGNING_SECRET ?? process.env.TWILIO_AUTH_TOKEN ?? "").trim();
  return configured || fallbackDevWsSecret;
}

export function assertProductionSecurityConfig(): void {
  if (!isProductionEnv()) return;
  const configuredWsSecret = (
    process.env.WS_SIGNING_SECRET ??
    process.env.TWILIO_AUTH_TOKEN ??
    ""
  ).trim();
  if (!configuredWsSecret) {
    throw new Error(
      "FATAL: WS_SIGNING_SECRET (or TWILIO_AUTH_TOKEN) is required in production."
    );
  }
}

export function getPaymentSecrets() {
  const paymeKey = (process.env.PAYME_MERCHANT_KEY ?? process.env.PAYME_TEST_KEY ?? "").trim();
  const clickSecret = (process.env.CLICK_SECRET_KEY ?? process.env.CLICK_TEST_SECRET ?? "").trim();
  const enforcePayme =
    isProductionEnv() ||
    (process.env.PAYME_ENFORCE_AUTH ?? "").trim().toLowerCase() === "true" ||
    Boolean(paymeKey);
  const enforceClick =
    isProductionEnv() ||
    (process.env.CLICK_ENFORCE_SIGNATURE ?? "").trim().toLowerCase() === "true" ||
    Boolean(clickSecret);
  return { paymeKey, clickSecret, enforcePayme, enforceClick };
}

export function getManualCardConfig() {
  const cardNumber = (process.env.MANUAL_CARD_NUMBER ?? config.payments.manualCardNumber).trim();
  const cardHolder =
    (process.env.MANUAL_CARD_HOLDER ?? config.payments.manualCardHolder).trim() || "SHAVQ PLATFORM";
  const bankName =
    (process.env.MANUAL_CARD_BANK ?? config.payments.manualCardBank).trim() || "Uzcard / Humo";
  const rawMin = Number(
    (process.env.MANUAL_PAYMENT_DEADLINE_MINUTES ?? String(config.payments.manualPaymentDeadlineMinutes)).trim()
  );
  const paymentDeadlineMinutes = Number.isFinite(rawMin)
    ? Math.max(5, Math.min(60, Math.round(rawMin)))
    : 15;
  return {
    cardNumber,
    cardHolder,
    bankName,
    paymentDeadlineMinutes,
    configured: Boolean(cardNumber),
  };
}

export function getClickConfig() {
  const rawIds = (process.env.CLICK_SERVICE_IDS ?? process.env.CLICK_SERVICE_ID ?? "").trim();
  const allowedServiceIds = rawIds
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
  const rawMin = Number((process.env.CLICK_PAYMENT_DEADLINE_MINUTES ?? "15").trim());
  const paymentDeadlineMinutes = Number.isFinite(rawMin)
    ? Math.max(5, Math.min(60, Math.round(rawMin)))
    : 15;
  return {
    allowedServiceIds,
    paymentDeadlineMinutes,
    merchantId: (process.env.CLICK_MERCHANT_ID ?? "").trim(),
    merchantUserId: (process.env.CLICK_MERCHANT_USER_ID ?? "").trim(),
  };
}

export function getTelegramNotificationConfig() {
  const enabled =
    (process.env.TELEGRAM_NOTIFICATIONS_ENABLED ?? "").trim().toLowerCase() === "true";
  const botToken = (process.env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const adminChatId = (process.env.TELEGRAM_ADMIN_CHAT_ID ?? "").trim();
  const adminPanelUrl = (
    process.env.ADMIN_PANEL_URL ?? "https://student-food-ai.vercel.app"
  )
    .trim()
    .replace(/\/$/, "");
  const rawTimeout = Number((process.env.TELEGRAM_HTTP_TIMEOUT_MS ?? "5000").trim());
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.max(1_000, Math.min(15_000, Math.round(rawTimeout)))
    : 5_000;
  const rawPoll = Number((process.env.TELEGRAM_OUTBOX_POLL_MS ?? "10000").trim());
  const pollIntervalMs = Number.isFinite(rawPoll)
    ? Math.max(2_000, Math.min(60_000, Math.round(rawPoll)))
    : 10_000;
  const rawLease = Number((process.env.TELEGRAM_OUTBOX_LEASE_SEC ?? "60").trim());
  const leaseSeconds = Number.isFinite(rawLease)
    ? Math.max(15, Math.min(300, Math.round(rawLease)))
    : 60;
  const rawMax = Number((process.env.TELEGRAM_OUTBOX_MAX_ATTEMPTS ?? "5").trim());
  const maxAttempts = Number.isFinite(rawMax)
    ? Math.max(1, Math.min(10, Math.round(rawMax)))
    : 5;

  return {
    enabled,
    botToken,
    adminChatId,
    adminPanelUrl,
    timeoutMs,
    pollIntervalMs,
    leaseSeconds,
    maxAttempts,
    isConfigured: Boolean(enabled && botToken && adminChatId),
  };
}