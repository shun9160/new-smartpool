/**
 * 1 Vault・1 日分の集計（仕様書 7.1）。副作用なし。計算式そのものは @smartpool/shared。
 */
import { dailyFeesAccrued, toMicroUsd, userShare, type MicroUsd } from "@smartpool/shared";
import type { Address } from "viem";

export interface PositionDay {
  positionIndex: number;
  token0: Address;
  token1: Address;
  /** 日末にまだ開いているか（閉じたポジションは量・未回収とも 0 として扱う） */
  activeAtEnd: boolean;
  /** 日末のポジション内のトークン量 */
  amount0: bigint;
  amount1: bigint;
  /** 日末の未回収手数料 */
  unclaimed0: bigint;
  unclaimed1: bigint;
  inRange: boolean;
  /** 前日の日末の未回収手数料（前日の記録が無ければ null = その日に作られた or 前日の集計が失敗） */
  unclaimedStart: { unclaimed0: bigint; unclaimed1: bigint } | null;
  /** その日に回収した額（FeesCollected の合計） */
  collected0: bigint;
  collected1: bigint;
}

export interface TokenPrice {
  decimals: number;
  priceMicroUsd: MicroUsd;
}

export interface VaultDayInput {
  positions: PositionDay[];
  prices: Map<string, TokenPrice>;
  /** 持ち主以外の取り分の合計（bps） */
  othersBps: number;
  /** 前回の確定した集計の累計収益（無ければ 0） */
  previousCumulative: MicroUsd;
  /** 日末までの純入金額（入金 − 出金、USD 換算済み） */
  netDepositUsd: MicroUsd;
  /** その日のレンジ内サンプル。無ければ日末の状態で代用 */
  rangeSamples: { inRange: number; total: number };
}

export interface VaultDayResult {
  positionValueUsd: MicroUsd;
  fees24hUsd: MicroUsd;
  fees24hUserUsd: MicroUsd;
  cumulativeEarningsUsd: MicroUsd;
  netDepositUsd: MicroUsd;
  inRangeRatio: number;
}

function price(prices: Map<string, TokenPrice>, token: string): TokenPrice {
  const p = prices.get(token.toLowerCase());
  if (!p) throw new Error(`no price for ${token}`);
  return p;
}

function usd(prices: Map<string, TokenPrice>, token: string, amount: bigint): MicroUsd {
  if (amount === 0n) return 0n;
  const p = price(prices, token);
  return toMicroUsd(amount, p.decimals, p.priceMicroUsd);
}

export function computeVaultDay(input: VaultDayInput): VaultDayResult {
  let positionValueUsd = 0n;
  let fees24hUsd = 0n;
  for (const p of input.positions) {
    const end0 = p.activeAtEnd ? p.unclaimed0 : 0n;
    const end1 = p.activeAtEnd ? p.unclaimed1 : 0n;
    const fee0 = dailyFeesAccrued({ unclaimedStart: p.unclaimedStart?.unclaimed0 ?? 0n, unclaimedEnd: end0, collectedDuringDay: p.collected0 });
    const fee1 = dailyFeesAccrued({ unclaimedStart: p.unclaimedStart?.unclaimed1 ?? 0n, unclaimedEnd: end1, collectedDuringDay: p.collected1 });
    fees24hUsd += usd(input.prices, p.token0, fee0) + usd(input.prices, p.token1, fee1);
    if (p.activeAtEnd) positionValueUsd += usd(input.prices, p.token0, p.amount0) + usd(input.prices, p.token1, p.amount1);
  }
  const fees24hUserUsd = userShare(fees24hUsd, input.othersBps);

  let inRangeRatio: number;
  if (input.rangeSamples.total > 0) {
    inRangeRatio = input.rangeSamples.inRange / input.rangeSamples.total;
  } else {
    const active = input.positions.filter((p) => p.activeAtEnd);
    inRangeRatio = active.length === 0 ? 0 : active.filter((p) => p.inRange).length / active.length;
  }

  return {
    positionValueUsd,
    fees24hUsd,
    fees24hUserUsd,
    cumulativeEarningsUsd: input.previousCumulative + fees24hUserUsd,
    netDepositUsd: input.netDepositUsd,
    inRangeRatio,
  };
}

/** トークン 1 枚の価格（オラクルの 1e18 = 1 USD）→ microUSD */
export function oracleUsdToMicro(valueE18: bigint): MicroUsd {
  return valueE18 / 1_000_000_000_000n;
}
