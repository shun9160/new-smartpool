/**
 * 集中流動性の近似計算（Bot の計画用。最終的な安全性はコントラクト側のチェックで担保する）。
 * 価格は token1 / token0（最小単位どうし）。
 */
import type { TickRange } from "./rebalance.js";

export function tickToSqrtPrice(tick: number): number {
  return Math.pow(1.0001, tick / 2);
}

export function tickToPrice(tick: number): number {
  return Math.pow(1.0001, tick);
}

/**
 * 範囲 [lower, upper) に流動性を入れるとき、token0 が占める価値の割合（token1 建て, 0〜1）。
 * 範囲より下なら 1（token0 のみ）、上なら 0（token1 のみ）。
 */
export function token0ValueShare(currentTick: number, r: TickRange): number {
  if (currentTick < r.tickLower) return 1;
  if (currentTick >= r.tickUpper) return 0;
  const sp = tickToSqrtPrice(currentTick);
  const sa = tickToSqrtPrice(r.tickLower);
  const sb = tickToSqrtPrice(r.tickUpper);
  // L=1 のときの各トークン量
  const amount0 = 1 / sp - 1 / sb;
  const amount1 = sp - sa;
  const value0 = amount0 * sp * sp;
  return value0 / (value0 + amount1);
}

/** 流動性 L から現在価格でのトークン量（最小単位, 近似） */
export function amountsForLiquidity(liquidity: bigint, currentTick: number, r: TickRange): { amount0: bigint; amount1: bigint } {
  const L = Number(liquidity);
  const sa = tickToSqrtPrice(r.tickLower);
  const sb = tickToSqrtPrice(r.tickUpper);
  const sp = Math.min(Math.max(tickToSqrtPrice(currentTick), sa), sb);
  const a0 = L * (1 / sp - 1 / sb);
  const a1 = L * (sp - sa);
  return { amount0: BigInt(Math.floor(Math.max(a0, 0))), amount1: BigInt(Math.floor(Math.max(a1, 0))) };
}

/**
 * 手持ち (amount0, amount1) を新しい範囲の比率に合わせるためのスワップ量を計算する。
 * zeroForOne = true なら token0 を amountIn 売る。buffer は丸め誤差で残高不足にならないための控えめ係数。
 * 価格は簡易に現在価格で計算する（スワップの価格影響は最低受取額のチェックでカバー）。
 */
export function swapToRatio(args: {
  amount0: bigint;
  amount1: bigint;
  currentTick: number;
  range: TickRange;
  buffer?: number;
}): { zeroForOne: boolean; amountIn: bigint } | null {
  const price = tickToPrice(args.currentTick);
  const v0 = Number(args.amount0) * price; // token1 建て
  const v1 = Number(args.amount1);
  const total = v0 + v1;
  if (total === 0) return null;
  const target0 = token0ValueShare(args.currentTick, args.range) * total;
  const buffer = args.buffer ?? 0.995;
  if (v0 > target0) {
    const amountIn = BigInt(Math.floor(((v0 - target0) / price) * buffer));
    return amountIn > 0n ? { zeroForOne: true, amountIn: amountIn > args.amount0 ? args.amount0 : amountIn } : null;
  }
  const amountIn = BigInt(Math.floor((target0 - v0) * buffer));
  return amountIn > 0n ? { zeroForOne: false, amountIn: amountIn > args.amount1 ? args.amount1 : amountIn } : null;
}
