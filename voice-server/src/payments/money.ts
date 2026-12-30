// ============================================================================
// Exact Decimal / BigInt Money Arithmetic — Zero JS Floating-Point Financial Math
// Implements TASK 254–258 money precision & FX conversion guarantees.
// ============================================================================

export const PG_BIGINT_MAX = 9_223_372_036_854_775_807n; // (2^63) - 1
export const MAX_ORDER_UZS_TIYIN = 10_000_000_000n; // 100,000,000.00 UZS business ceiling
export const MAX_ORDER_USD_CENTS = 99_999_999n; // NUMERIC(8, 2) ceiling (999,999.99 USD)
export const MAX_FX_RATE_MICROS = 99_999_999_999_999n; // NUMERIC(14, 4) ceiling

export class MoneyValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MoneyValidationError";
    this.code = code;
  }
}

/**
 * Strictly parses a non-negative decimal string with at most `scale` fractional digits
 * into an exact BigInt minor unit.
 * Rejects scientific notation (1e5), signs (-/+), sub-unit decimals, commas, NaN/Infinity,
 * and values exceeding PostgreSQL BIGINT or configured business bounds.
 */
export function parseStrictDecimalToBigInt(
  raw: unknown,
  scale: number,
  options: { allowZero?: boolean; maxMinor?: bigint } = {}
): bigint {
  if (typeof raw !== "string") {
    throw new MoneyValidationError("INVALID_MONEY_TYPE", "Money amount must be a decimal string.");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MoneyValidationError("EMPTY_MONEY_STRING", "Money amount cannot be empty.");
  }
  if (!Number.isInteger(scale) || scale < 0 || scale > 6) {
    throw new MoneyValidationError("INVALID_SCALE", "Unsupported decimal scale.");
  }

  const pattern = scale === 0 ? /^\d+$/ : new RegExp(`^\\d+(?:\\.\\d{1,${scale}})?$`);
  if (!pattern.test(trimmed)) {
    throw new MoneyValidationError(
      "MALFORMED_DECIMAL",
      `Invalid decimal string for scale ${scale}: rejected (no scientific notation, signs, or sub-unit fractions allowed).`
    );
  }

  const [wholePart, fracPart = ""] = trimmed.split(".");
  const fracPadded = scale > 0 ? fracPart.padEnd(scale, "0") : "";
  const factor = 10n ** BigInt(scale);
  const minor = BigInt(wholePart) * factor + (fracPadded ? BigInt(fracPadded) : 0n);

  if (!options.allowZero && minor <= 0n) {
    throw new MoneyValidationError("NON_POSITIVE_AMOUNT", "Money amount must be strictly positive.");
  }
  if (minor > PG_BIGINT_MAX) {
    throw new MoneyValidationError("BIGINT_OVERFLOW", "Money amount exceeds PostgreSQL BIGINT maximum.");
  }
  if (options.maxMinor !== undefined && minor > options.maxMinor) {
    throw new MoneyValidationError("AMOUNT_EXCEEDS_LIMIT", "Money amount exceeds allowed business ceiling.");
  }

  return minor;
}

/**
 * Parses a Click UZS amount string (in soums, e.g. "15000" or "15000.00") into exact BigInt tiyin.
 * Rejects sub-tiyin values ("100.005"), scientific notation ("1e5"), negative values, and overflows.
 */
export function parseUzsToTiyin(rawAmount: unknown): bigint {
  return parseStrictDecimalToBigInt(rawAmount, 2, {
    allowZero: false,
    maxMinor: MAX_ORDER_UZS_TIYIN,
  });
}

/**
 * Parses a USD decimal string (e.g. "4.95") into exact BigInt cents.
 */
export function parseUsdToCents(rawAmount: unknown): bigint {
  return parseStrictDecimalToBigInt(rawAmount, 2, {
    allowZero: false,
    maxMinor: MAX_ORDER_USD_CENTS,
  });
}

/**
 * Parses a PostgreSQL NUMERIC(14, 4) FX rate string (e.g. "12950.0000") into exact BigInt
 * scaled by 10,000 (rateMicros).
 */
export function parseFxRateToMicros(rawRate: unknown): bigint {
  return parseStrictDecimalToBigInt(rawRate, 4, {
    allowZero: false,
    maxMinor: MAX_FX_RATE_MICROS,
  });
}

/**
 * Converts USD cents (10^-2 USD) to UZS tiyin (10^-2 UZS) using an approved FX rate
 * scaled by 10^4 (UZS per 1 USD), purely in BigInt arithmetic.
 *
 * Rounding rule (documented & deterministic):
 *   Exact product = usdCents * fxRateMicros (in 10^-4 tiyin).
 *   Half-up rounding to nearest integer tiyin: (product + 5000n) / 10000n.
 *   Example: $1.00 (100n cents) * 12950.1234 (129501234n) = 12950123400n -> 1295012n tiyin (12950.12 UZS).
 */
export function convertUsdCentsToUzsTiyin(usdCents: bigint, fxRateMicros: bigint): bigint {
  if (usdCents <= 0n) {
    throw new MoneyValidationError("NON_POSITIVE_AMOUNT", "USD cents must be strictly positive.");
  }
  if (fxRateMicros <= 0n) {
    throw new MoneyValidationError("INVALID_FX_RATE", "FX rate must be strictly positive.");
  }
  const tiyin = (usdCents * fxRateMicros + 5_000n) / 10_000n;
  if (tiyin <= 0n) {
    throw new MoneyValidationError("NON_POSITIVE_AMOUNT", "Converted UZS tiyin must be strictly positive.");
  }
  if (tiyin > PG_BIGINT_MAX) {
    throw new MoneyValidationError("BIGINT_OVERFLOW", "Converted UZS tiyin exceeds PostgreSQL BIGINT maximum.");
  }
  if (tiyin > MAX_ORDER_UZS_TIYIN) {
    throw new MoneyValidationError("AMOUNT_EXCEEDS_LIMIT", "Converted UZS tiyin exceeds business ceiling.");
  }
  return tiyin;
}

/**
 * Formats exact BigInt tiyin to a standard 2-decimal UZS string (e.g. 1500050n -> "15000.50")
 * without converting to JS Number.
 */
export function formatTiyinToUzsString(tiyin: bigint): string {
  if (tiyin < 0n) {
    throw new MoneyValidationError("NON_POSITIVE_AMOUNT", "Cannot format negative tiyin.");
  }
  const whole = tiyin / 100n;
  const frac = (tiyin % 100n).toString().padStart(2, "0");
  return `${whole.toString()}.${frac}`;
}
