export type CurrencyCode = "UZS" | "USD";

export const DEFAULT_UZS_RATE = 12900;

export function formatMoney(
  usdAmount: number,
  currency: CurrencyCode,
  uzsRate = DEFAULT_UZS_RATE
): string {
  const safe = Number.isFinite(usdAmount) ? usdAmount : 0;
  if (currency === "USD") {
    return `$${safe.toFixed(2)}`;
  }
  const uzs = Math.round((safe * uzsRate) / 100) * 100;
  const formatted = uzs.toString().replace(/\B(?=(\d{3})+(?!\d))/g, " ");
  return `${formatted} so'm`;
}

export function usdToDisplayInput(
  usdAmount: number,
  currency: CurrencyCode,
  uzsRate = DEFAULT_UZS_RATE
): number {
  const safe = Number.isFinite(usdAmount) ? usdAmount : 0;
  if (currency === "UZS") {
    return Math.round((safe * uzsRate) / 500) * 500;
  }
  return Number(safe.toFixed(2));
}

export function displayInputToUsd(
  inputAmount: number,
  currency: CurrencyCode,
  uzsRate = DEFAULT_UZS_RATE
): number {
  const safe = Number.isFinite(inputAmount) ? inputAmount : 0;
  if (currency === "UZS") {
    return Number((safe / uzsRate).toFixed(2));
  }
  return Number(safe.toFixed(2));
}
