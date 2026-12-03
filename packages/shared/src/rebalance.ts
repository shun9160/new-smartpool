/**
 * リバランスの判定（仕様書 4.2）。
 */
import { RebalanceMode } from "./types.js";

export const MAX_REBALANCE_DELAY_SEC = 48 * 3600;
export const REBALANCE_DELAY_OPTIONS_SEC = [0, 1, 6, 12, 24, 48].map((h) => h * 3600);
export const RANGE_WIDTH_OPTIONS_BPS = [150, 300, 600, 1000];

export interface TickRange {
  tickLower: number;
  tickUpper: number;
}

/** Uniswap の範囲は [tickLower, tickUpper)。現在tickがこの外ならレンジ外 */
export function isInRange(currentTick: number, r: TickRange): boolean {
  return currentTick >= r.tickLower && currentTick < r.tickUpper;
}

/**
 * レンジ外になった時刻（outOfRangeSince, ms）を更新する。
 * レンジ内に戻ったら null に戻す。
 */
export function trackOutOfRange(
  currentTick: number,
  r: TickRange,
  outOfRangeSince: number | null,
  nowMs: number,
): number | null {
  if (isInRange(currentTick, r)) return null;
  return outOfRangeSince ?? nowMs;
}

/** レンジ外の時間がリバランス遅延を超えたら置き直し対象 */
export function shouldRebalance(outOfRangeSince: number | null, nowMs: number, delaySec: number): boolean {
  if (outOfRangeSince === null) return false;
  if (delaySec < 0 || delaySec > MAX_REBALANCE_DELAY_SEC) throw new Error("invalid rebalance delay");
  return nowMs - outOfRangeSince >= delaySec * 1000;
}

const LOG_BASE = Math.log(1.0001);

/** 価格比率 → tick 差分 */
function ratioToTicks(ratio: number): number {
  return Math.log(ratio) / LOG_BASE;
}

function floorToSpacing(t: number, spacing: number): number {
  return Math.floor(t / spacing) * spacing;
}
function ceilToSpacing(t: number, spacing: number): number {
  return Math.ceil(t / spacing) * spacing;
}

/**
 * 新しいレンジを決める。rangeWidthBps はレンジ全体の幅（例 600 = 現在価格 ±3%）。
 * - 通常: 現在価格を中心に置く（スワップで比率を合わせる）
 * - スワップなし: 現在価格の片側だけに置く。上に抜けた（手持ちが token1）なら現在価格の下側、
 *   下に抜けた（手持ちが token0）なら上側。
 */
export function computeNewRange(args: {
  currentTick: number;
  rangeWidthBps: number;
  tickSpacing: number;
  mode: RebalanceMode;
  /** スワップなし時に必要。旧レンジに対して価格が上に抜けたか */
  exitedAbove?: boolean;
}): TickRange {
  const { currentTick, rangeWidthBps, tickSpacing, mode } = args;
  if (rangeWidthBps <= 0) throw new Error("rangeWidthBps must be > 0");
  const half = rangeWidthBps / 2 / 10_000;
  const down = ratioToTicks(1 - half); // 負
  const up = ratioToTicks(1 + half); // 正
  const fullWidth = Math.max(tickSpacing, ceilToSpacing(up - down, tickSpacing));

  if (mode === RebalanceMode.NoSwap) {
    if (args.exitedAbove === undefined) throw new Error("exitedAbove is required for NoSwap mode");
    if (args.exitedAbove) {
      const upper = floorToSpacing(currentTick, tickSpacing);
      return { tickLower: upper - fullWidth, tickUpper: upper };
    }
    const lower = ceilToSpacing(currentTick + 1, tickSpacing);
    return { tickLower: lower, tickUpper: lower + fullWidth };
  }

  let lower = floorToSpacing(currentTick + down, tickSpacing);
  let upper = ceilToSpacing(currentTick + up, tickSpacing);
  if (upper - lower < tickSpacing) upper = lower + tickSpacing;
  if (!isInRange(currentTick, { tickLower: lower, tickUpper: upper })) {
    // 丸めで外れた場合の保険
    lower = floorToSpacing(currentTick, tickSpacing);
    upper = lower + Math.max(fullWidth, tickSpacing);
  }
  return { tickLower: lower, tickUpper: upper };
}

/** スリッページ上限から最低受取額を計算 */
export function minAmountOut(expectedOut: bigint, maxSlippageBps: number): bigint {
  if (maxSlippageBps < 0 || maxSlippageBps > 10_000) throw new Error("invalid slippage");
  return (expectedOut * BigInt(10_000 - maxSlippageBps)) / 10_000n;
}
