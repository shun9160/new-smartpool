/**
 * 配分ズレの判定（仕様書 4.3）。
 */
import type { MicroUsd } from "./types.js";

export const DEFAULT_DRIFT_THRESHOLD_BPS = 1_000; // 10ポイント（要確認）

export interface DriftLeg {
  poolId: string;
  targetBps: number;
  valueUsd: MicroUsd;
}

export interface DriftResult {
  poolId: string;
  targetBps: number;
  actualBps: number;
  /** actual - target（bps） */
  diffBps: number;
}

export function computeDrift(legs: DriftLeg[]): DriftResult[] {
  const total = legs.reduce((a, l) => a + l.valueUsd, 0n);
  return legs.map((l) => {
    const actualBps = total === 0n ? 0 : Number((l.valueUsd * 10_000n) / total);
    return { poolId: l.poolId, targetBps: l.targetBps, actualBps, diffBps: actualBps - l.targetBps };
  });
}

export function needsDriftAdjustment(legs: DriftLeg[], thresholdBps = DEFAULT_DRIFT_THRESHOLD_BPS): boolean {
  return computeDrift(legs).some((d) => Math.abs(d.diffBps) > thresholdBps);
}

export interface DriftMove {
  fromPoolId: string;
  toPoolId: string;
  amountUsd: MicroUsd;
}

/**
 * 調整計画: 「多すぎるペアの一部解除 → スワップ → 少ないペアへの追加」。
 * 多いペアから少ないペアへの移動額を貪欲に組む。合計移動額は maxMoveUsd を超えない。
 */
export function planDriftAdjustment(
  legs: DriftLeg[],
  maxMoveUsd: MicroUsd,
  thresholdBps = DEFAULT_DRIFT_THRESHOLD_BPS,
): DriftMove[] {
  if (!needsDriftAdjustment(legs, thresholdBps)) return [];
  const total = legs.reduce((a, l) => a + l.valueUsd, 0n);
  const excess = legs
    .map((l) => ({ id: l.poolId, amt: l.valueUsd - (total * BigInt(l.targetBps)) / 10_000n }))
    .filter((x) => x.amt > 0n)
    .sort((a, b) => (b.amt > a.amt ? 1 : -1));
  const deficit = legs
    .map((l) => ({ id: l.poolId, amt: (total * BigInt(l.targetBps)) / 10_000n - l.valueUsd }))
    .filter((x) => x.amt > 0n)
    .sort((a, b) => (b.amt > a.amt ? 1 : -1));

  const moves: DriftMove[] = [];
  let budget = maxMoveUsd;
  let i = 0;
  let j = 0;
  while (i < excess.length && j < deficit.length && budget > 0n) {
    const e = excess[i]!;
    const d = deficit[j]!;
    let amt = e.amt < d.amt ? e.amt : d.amt;
    if (amt > budget) amt = budget;
    if (amt > 0n) moves.push({ fromPoolId: e.id, toPoolId: d.id, amountUsd: amt });
    e.amt -= amt;
    d.amt -= amt;
    budget -= amt;
    if (e.amt === 0n) i++;
    if (d.amt === 0n) j++;
  }
  return moves;
}
