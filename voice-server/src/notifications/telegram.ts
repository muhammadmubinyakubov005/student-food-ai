import { maskPaymentRef } from "../db/repository.js";

// ============================================================================
// Outbound-Only Telegram Admin Notification Client
// - Strictly outbound (sendMessage). No incoming webhook, no getUpdates polling.
// - Never logs or returns bot token, Telegram bot URL, card PAN, QR, PIN, or JWT.
// - Informational only: Telegram message is NEVER a payment confirmation.
// ============================================================================

export interface TelegramPaymentPayload {
  event?: string;
  orderCode?: string;
  amountUsd?: number;
  currency?: string;
  paymentRef?: string | null;
  orderStatus?: string;
  paymentStatus?: string;
  paymentDeadlineAt?: string | null;
}

export interface TelegramSendResult {
  ok: boolean;
  retryable: boolean;
  statusCode?: number;
  error?: string;
}

export type TelegramFetchFn = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/**
 * Scrubs bot tokens, Telegram bot URLs, Bearer JWTs, and sensitive patterns
 * so they can NEVER leak into logs or notification_outbox.last_error.
 */
export function sanitizeTelegramError(raw: unknown, botToken?: string): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? "Unknown Telegram error");
  if (botToken && botToken.trim().length > 0) {
    msg = msg.split(botToken.trim()).join("[REDACTED_TOKEN]");
  }
  msg = msg.replace(/https?:\/\/api\.telegram\.org\/bot[^\s/]+/gi, "https://api.telegram.org/bot[REDACTED]");
  msg = msg.replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]");
  msg = msg.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  msg = msg.replace(/\b\d{12,19}\b/g, "[REDACTED_PAN]");
  return msg.slice(0, 240);
}

/**
 * Builds the informational-only Telegram admin alert for a pending manual card payment.
 * Contains ONLY safe fields: order code, amount/currency, masked payment ref, status,
 * admin panel URL, and explicit bank-verification warning.
 */
export function formatManualPaymentTelegramMessage(
  payload: TelegramPaymentPayload,
  adminPanelUrl: string
): string {
  const orderCode = String(payload.orderCode ?? "UNKNOWN").trim();
  const amountNum = Number(payload.amountUsd ?? 0);
  const amountStr = Number.isFinite(amountNum) ? amountNum.toFixed(2) : "0.00";
  const currency = String(payload.currency ?? "USD").trim().toUpperCase() || "USD";
  const maskedRef = maskPaymentRef(payload.paymentRef ?? null) ?? "N/A";
  const orderStatus = String(payload.orderStatus ?? "pending_payment").trim();
  const paymentStatus = String(payload.paymentStatus ?? "pending_verification").trim();
  const safeUrl = adminPanelUrl.trim().replace(/\/$/, "");

  return [
    "SHAVQ — Yangi karta to'lovi (tekshiruv kutilmoqda)",
    `Buyurtma: ${orderCode}`,
    `Summa: ${amountStr} ${currency}`,
    `To'lov cheki (maskalangan): ${maskedRef}`,
    `Holat: ${orderStatus} / ${paymentStatus}`,
    `Admin panel: ${safeUrl}`,
    "DIQQAT: Ushbu xabar to'lov tasdig'i EMAS. Mablag' tushganini bank ilovasida tekshirib, faqat Admin panel orqali Confirm yoki Reject qiling.",
  ].join("\n");
}

export async function sendTelegramAdminMessage(
  params: {
    botToken: string;
    chatId: string;
    text: string;
    timeoutMs: number;
  },
  fetchFn: TelegramFetchFn = globalThis.fetch as unknown as TelegramFetchFn
): Promise<TelegramSendResult> {
  const token = params.botToken.trim();
  const chatId = params.chatId.trim();
  if (!token || !chatId) {
    return { ok: false, retryable: false, error: "Telegram credentials not configured" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, params.timeoutMs));

  try {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;
    const resp = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: params.text,
        disable_web_page_preview: true,
      }),
      signal: controller.signal,
    });

    if (resp.ok) {
      let body: { ok?: boolean; description?: string } = { ok: true };
      try {
        body = (await resp.json()) as { ok?: boolean; description?: string };
      } catch {
        // 2xx with non-JSON body treated as delivered
      }
      if (body && body.ok === false) {
        return {
          ok: false,
          retryable: false,
          statusCode: resp.status,
          error: sanitizeTelegramError(body.description ?? "Telegram API returned ok=false", token),
        };
      }
      return { ok: true, retryable: false, statusCode: resp.status };
    }

    const retryable = resp.status === 429 || resp.status >= 500;
    return {
      ok: false,
      retryable,
      statusCode: resp.status,
      error: sanitizeTelegramError(`Telegram HTTP ${resp.status}`, token),
    };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
    return {
      ok: false,
      retryable: true,
      error: sanitizeTelegramError(
        isAbort ? `Telegram request timed out after ${params.timeoutMs}ms` : err,
        token
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}
