import { MICRO_USD_PER_USD, type MicroUsd } from "./types.js";

/** USD連動トークン（7.2: USDC・USDT・USDG は 1ドル固定） */
export const USD_PEGGED_SYMBOLS = new Set(["USDC", "USDT", "USDG"]);

/**
 * トークン量（最小単位）× 価格（1トークンあたり microUSD）→ microUSD。
 * 端数は切り捨て。
 */
export function toMicroUsd(amount: bigint, decimals: number, priceMicroUsd: MicroUsd): MicroUsd {
  if (amount < 0n) throw new Error("amount must be >= 0");
  return (amount * priceMicroUsd) / 10n ** BigInt(decimals);
}

/** microUSD を表示用の文字列へ（小数第6位まで） */
export function formatMicroUsd(v: MicroUsd): string {
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const whole = abs / MICRO_USD_PER_USD;
  const frac = (abs % MICRO_USD_PER_USD).toString().padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** "12.345678" 形式の文字列 → microUSD */
export function parseUsd(s: string): MicroUsd {
  const m = /^(-?)(\d+)(?:\.(\d{1,6}))?$/.exec(s.trim());
  if (!m) throw new Error(`invalid usd string: ${s}`);
  const v = BigInt(m[2]!) * MICRO_USD_PER_USD + BigInt((m[3] ?? "").padEnd(6, "0"));
  return m[1] ? -v : v;
}
