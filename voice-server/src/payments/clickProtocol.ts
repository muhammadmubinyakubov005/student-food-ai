import crypto from "node:crypto";
import { MoneyValidationError, parseUzsToTiyin } from "./money.js";

// ============================================================================
// Click SHOP API & Merchant API Protocol Adapter
// Verified formulas from official https://docs.click.uz/ (TASK 253).
// ============================================================================

export const CLICK_INT32_MAX = 2_147_483_647;

/**
 * Official Click SHOP API Merchant Error Codes (VERIFIED: docs.click.uz/en/shop-api/errors).
 */
export const CLICK_ERROR = {
  SUCCESS: 0,
  SIGN_CHECK_FAILED: -1,
  INCORRECT_AMOUNT: -2,
  ACTION_NOT_FOUND: -3,
  ALREADY_PAID: -4,
  USER_OR_ORDER_NOT_FOUND: -5,
  TRANSACTION_NOT_FOUND: -6,
  FAILED_TO_UPDATE: -7,
  ERROR_IN_REQUEST: -8,
  TRANSACTION_CANCELLED: -9,
} as const;

/**
 * UNVERIFIED IN OFFICIAL docs.click.uz (TASK 253 / TASK 257):
 * Official Click SHOP API docs do not explicitly state whether error JSON responses
 * must use HTTP 200 OK or 4xx. Isolated here pending Click Sandbox / Support confirmation.
 * Do NOT activate Staging/Production Click until confirmed in Sandbox.
 */
export const CLICK_SHOP_API_RESPONSE_HTTP_STATUS = 200;

export interface ClickErrorResponse {
  click_trans_id: string;
  merchant_trans_id: string;
  error: number;
  error_note: string;
}

export interface ValidatedClickCallback {
  clickTransId: string;
  serviceId: string;
  clickPaydocId: string | null;
  merchantTransId: string;
  merchantPrepareId: number | null;
  merchantPrepareIdRaw: string;
  rawAmount: string; // Preserved verbatim for signature verification
  amountTiyin: bigint; // Exact BigInt minor units for financial checks
  action: 0 | 1;
  errorCode: number;
  errorNote: string;
  signTime: string;
  signString: string;
  signatureValid: boolean;
}

export type ClickCallbackParseResult =
  | { ok: true; callback: ValidatedClickCallback }
  | { ok: false; response: ClickErrorResponse };

function timingSafeEqualStr(a: string, b: string): boolean {
  const hA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hA, hB);
}

/**
 * Strictly parses a positive signed 32-bit integer (Click's documented `int` type
 * for merchant_prepare_id and merchant_confirm_id).
 */
export function parseClickInt32(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const bi = BigInt(s);
  if (bi < 1n || bi > BigInt(CLICK_INT32_MAX)) return null;
  return Number(bi);
}

/**
 * VERIFIED Prepare (action=0) signature formula (docs.click.uz/en/shop-api/requests):
 *   md5(click_trans_id + service_id + SECRET_KEY + merchant_trans_id + amount + action + sign_time)
 * Uses exact raw `amount` string without reformatting.
 */
export function computeClickPrepareSignString(params: {
  clickTransId: string;
  serviceId: string;
  secretKey: string;
  merchantTransId: string;
  rawAmount: string;
  signTime: string;
}): string {
  const input = `${params.clickTransId}${params.serviceId}${params.secretKey}${params.merchantTransId}${params.rawAmount}0${params.signTime}`;
  return crypto.createHash("md5").update(input, "utf8").digest("hex");
}

/**
 * VERIFIED Complete (action=1) signature formula (docs.click.uz/en/shop-api/requests):
 *   md5(click_trans_id + service_id + SECRET_KEY + merchant_trans_id + merchant_prepare_id + amount + action + sign_time)
 * Uses exact raw `amount` string and raw `merchant_prepare_id` string without reformatting.
 */
export function computeClickCompleteSignString(params: {
  clickTransId: string;
  serviceId: string;
  secretKey: string;
  merchantTransId: string;
  merchantPrepareIdRaw: string;
  rawAmount: string;
  signTime: string;
}): string {
  const input = `${params.clickTransId}${params.serviceId}${params.secretKey}${params.merchantTransId}${params.merchantPrepareIdRaw}${params.rawAmount}1${params.signTime}`;
  return crypto.createHash("md5").update(input, "utf8").digest("hex");
}

/**
 * VERIFIED Merchant API Auth header formula (docs.click.uz/en/merchant-api/requests):
 *   Auth: merchant_user_id:sha1(timestamp + secret_key):timestamp
 * Note: Not used for live calls in Gate 1 (local-only).
 */
export function buildClickMerchantApiAuthHeader(
  merchantUserId: string,
  secretKey: string,
  timestampSec = Math.floor(Date.now() / 1000)
): string {
  const ts = String(timestampSec);
  const digest = crypto.createHash("sha1").update(`${ts}${secretKey}`, "utf8").digest("hex");
  return `${merchantUserId}:${digest}:${ts}`;
}

function makeClickError(
  clickTransId: string,
  merchantTransId: string,
  error: number,
  errorNote: string
): ClickCallbackParseResult {
  return {
    ok: false,
    response: {
      click_trans_id: clickTransId,
      merchant_trans_id: merchantTransId,
      error,
      error_note: errorNote,
    },
  };
}

/**
 * Pre-DB stateless Click SHOP API callback validation & signature verification.
 * Keeps raw callback strings strictly separated from validated internal values.
 */
export function parseAndVerifyClickCallback(
  rawBody: Record<string, unknown>,
  options: {
    clickSecret: string;
    enforceSignature: boolean;
    allowedServiceIds: readonly string[];
  }
): ClickCallbackParseResult {
  const clickTransId = rawBody.click_trans_id !== undefined && rawBody.click_trans_id !== null
    ? String(rawBody.click_trans_id).trim()
    : "";
  const serviceId = rawBody.service_id !== undefined && rawBody.service_id !== null
    ? String(rawBody.service_id).trim()
    : "";
  const clickPaydocIdRaw = rawBody.click_paydoc_id !== undefined && rawBody.click_paydoc_id !== null
    ? String(rawBody.click_paydoc_id).trim()
    : "";
  const merchantTransId = rawBody.merchant_trans_id !== undefined && rawBody.merchant_trans_id !== null
    ? String(rawBody.merchant_trans_id).trim()
    : "";
  const merchantPrepareIdRaw =
    rawBody.merchant_prepare_id !== undefined && rawBody.merchant_prepare_id !== null
      ? String(rawBody.merchant_prepare_id).trim()
      : "";
  // Preserve raw amount string verbatim for MD5 verification (do NOT reformat or convert via Number)
  const rawAmount =
    typeof rawBody.amount === "string"
      ? rawBody.amount
      : rawBody.amount !== undefined && rawBody.amount !== null
      ? String(rawBody.amount)
      : "";
  const actionRaw = rawBody.action !== undefined && rawBody.action !== null ? String(rawBody.action).trim() : "";
  const signTime = rawBody.sign_time !== undefined && rawBody.sign_time !== null ? String(rawBody.sign_time).trim() : "";
  const signString =
    rawBody.sign_string !== undefined && rawBody.sign_string !== null ? String(rawBody.sign_string).trim() : "";
  const errorRaw = rawBody.error !== undefined && rawBody.error !== null ? String(rawBody.error).trim() : "0";
  const errorNote = rawBody.error_note !== undefined && rawBody.error_note !== null ? String(rawBody.error_note).trim() : "";

  // 1. Validate required identifiers
  if (!clickTransId || !/^\d+$/.test(clickTransId) || !merchantTransId) {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.ERROR_IN_REQUEST,
      "Invalid or missing click_trans_id / merchant_trans_id"
    );
  }

  // 2. Validate action (only 0=Prepare or 1=Complete)
  if (actionRaw !== "0" && actionRaw !== "1") {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.ACTION_NOT_FOUND,
      "Action not found"
    );
  }
  const action: 0 | 1 = actionRaw === "0" ? 0 : 1;

  // 3. Validate service_id format & allowlist (fail-closed when configured or enforced)
  if (!serviceId || !/^\d+$/.test(serviceId)) {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.ERROR_IN_REQUEST,
      "Invalid service_id"
    );
  }
  if (options.allowedServiceIds.length > 0) {
    if (!options.allowedServiceIds.includes(serviceId)) {
      return makeClickError(
        clickTransId,
        merchantTransId,
        CLICK_ERROR.ERROR_IN_REQUEST,
        "Unauthorized service_id"
      );
    }
  } else if (options.enforceSignature) {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.ERROR_IN_REQUEST,
      "CLICK_SERVICE_ID allowlist is not configured"
    );
  }

  // 4. Validate sign_time
  if (!signTime) {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.ERROR_IN_REQUEST,
      "Missing sign_time"
    );
  }

  // 5. For Complete (action=1), validate merchant_prepare_id 32-bit int bounds
  let merchantPrepareId: number | null = null;
  if (action === 1) {
    merchantPrepareId = parseClickInt32(merchantPrepareIdRaw);
    if (merchantPrepareId === null) {
      return makeClickError(
        clickTransId,
        merchantTransId,
        CLICK_ERROR.TRANSACTION_NOT_FOUND,
        "Transaction does not exist"
      );
    }
  }

  // 6. Verify MD5 signature using exact raw amount string BEFORE numeric conversion
  let signatureValid = false;
  if (options.clickSecret && /^[0-9a-fA-F]{32}$/.test(signString)) {
    const expectedMd5 =
      action === 0
        ? computeClickPrepareSignString({
            clickTransId,
            serviceId,
            secretKey: options.clickSecret,
            merchantTransId,
            rawAmount,
            signTime,
          })
        : computeClickCompleteSignString({
            clickTransId,
            serviceId,
            secretKey: options.clickSecret,
            merchantTransId,
            merchantPrepareIdRaw,
            rawAmount,
            signTime,
          });
    signatureValid = timingSafeEqualStr(expectedMd5.toLowerCase(), signString.toLowerCase());
  }

  if (options.enforceSignature && !signatureValid) {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.SIGN_CHECK_FAILED,
      "SIGN CHECK FAILED!"
    );
  }

  // 7. Parse raw amount string strictly into BigInt tiyin
  let amountTiyin: bigint;
  try {
    amountTiyin = parseUzsToTiyin(rawAmount);
  } catch (err) {
    const msg = err instanceof MoneyValidationError ? "Incorrect parameter amount" : "Incorrect parameter amount";
    return makeClickError(clickTransId, merchantTransId, CLICK_ERROR.INCORRECT_AMOUNT, msg);
  }

  // 8. Parse Click error code integer
  if (!/^-?\d+$/.test(errorRaw)) {
    return makeClickError(
      clickTransId,
      merchantTransId,
      CLICK_ERROR.ERROR_IN_REQUEST,
      "Invalid error code"
    );
  }
  const errorCode = Number(errorRaw);

  return {
    ok: true,
    callback: {
      clickTransId,
      serviceId,
      clickPaydocId: clickPaydocIdRaw || null,
      merchantTransId,
      merchantPrepareId,
      merchantPrepareIdRaw,
      rawAmount,
      amountTiyin,
      action,
      errorCode,
      errorNote,
      signTime,
      signString,
      signatureValid,
    },
  };
}
