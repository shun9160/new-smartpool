/**
 * プランのAPR（仕様書 7.4）。
 */
import type { MicroUsd } from "./types.js";

/**
 * ペアごとの想定APR = 過去30日のプール手数料 ÷ プールの流動性 × レンジ幅による倍率 × レンジ内率 × 365/30 − リバランス・スワップ費用
 * rebalanceCostRatio は年率換算済みの費用率（例 0.01 = 年1%）。
 */
export function expectedPairApr(args: {
  poolFees30d: MicroUsd;
  poolLiquidityUsd: MicroUsd;
  concentrationMultiplier: number;
  inRangeRatio: number;
  rebalanceCostRatio: number;
}): number {
  if (args.poolLiquidityUsd <= 0n) return 0;
  const base = Number((args.poolFees30d * 1_000_000_000n) / args.poolLiquidityUsd) / 1e9;
  return base * args.concentrationMultiplier * args.inRangeRatio * (365 / 30) - args.rebalanceCostRatio;
}

/**
 * 集中流動性の倍率（フルレンジ比の資本効率）。幅 ±h のレンジでは 1 / (1 - 1/sqrt(1+h))（近似: 価格比 p_u/p_l から）
 * rangeWidthBps はレンジ全体の幅。
 */
export function concentrationMultiplier(rangeWidthBps: number): number {
  const half = rangeWidthBps / 2 / 10_000;
  const pl = 1 - half;
  const pu = 1 + half;
  // 1 / (1 - (pl/pu)^(1/4)) は Uniswap V3 論文の効率式
  return 1 / (1 - Math.pow(pl / pu, 0.25));
}

/** プランの想定APR = 配分で重みづけした平均 */
export function weightedApr(items: { weightBps: number; apr: number }[]): number {
  const total = items.reduce((a, i) => a + i.weightBps, 0);
  if (total === 0) return 0;
  return items.reduce((a, i) => a + i.apr * i.weightBps, 0) / total;
}

/** 想定APRの幅（暫定: 直近30日の日次値の平均 ± 標準偏差。方法は要確認） */
export function aprBand(dailyAprs: number[]): { low: number; high: number; mid: number } {
  if (dailyAprs.length === 0) return { low: 0, high: 0, mid: 0 };
  const mid = dailyAprs.reduce((a, b) => a + b, 0) / dailyAprs.length;
  const sd = Math.sqrt(dailyAprs.reduce((a, b) => a + (b - mid) ** 2, 0) / dailyAprs.length);
  return { low: Math.max(0, mid - sd), high: mid + sd, mid };
}

/** 実績APR = そのプラン版の全Vaultの実績年率をポジション価値で重みづけした平均 */
export function planRealizedApr(vaults: { apr: number; positionValue: MicroUsd }[]): number {
  const total = vaults.reduce((a, v) => a + v.positionValue, 0n);
  if (total === 0n) return 0;
  return vaults.reduce((a, v) => a + v.apr * Number((v.positionValue * 1_000_000n) / total), 0) / 1_000_000;
}
