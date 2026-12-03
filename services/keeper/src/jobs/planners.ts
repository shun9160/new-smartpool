/**
 * Bot の判断ロジック（副作用なし）。数値は計画用の近似で、安全性はコントラクト側のチェックで担保する。
 */
import type { Address, Hex } from "viem";
import {
  amountsForLiquidity,
  computeDrift,
  computeNewRange,
  needsDriftAdjustment,
  RebalanceMode,
  shouldRebalance,
  swapToRatio,
  token0ValueShare,
  trackOutOfRange,
  type AllocationLeg,
  type TickRange,
  type VaultSettings,
} from "@smartpool/shared";
import { NEW_POSITION, type LegAction, type PoolState, type PositionState, type VaultState } from "../types.js";

/** トークンの USD 価格（最小単位あたり） */
export type PriceMap = Map<Address, number>;

const lc = (a: string) => a.toLowerCase() as Address;

function priceOf(prices: PriceMap, token: Address): number {
  const p = prices.get(lc(token));
  if (p === undefined || !(p > 0)) throw new Error(`no price for ${token}`);
  return p;
}

// ---------------------------------------------------------------------------
// リバランス（4.2）
// ---------------------------------------------------------------------------

export interface RebalancePlan {
  positionId: bigint;
  range: TickRange;
  swap: { zeroForOne: boolean; amountIn: bigint } | null;
}

export function planRebalance(args: {
  position: PositionState;
  pool: PoolState;
  settings: VaultSettings;
  rangeWidthBps: number;
  outOfRangeSince: number | null;
  nowMs: number;
}): { outOfRangeSince: number | null; plan: RebalancePlan | null } {
  const { position, pool, settings, nowMs } = args;
  const oldRange = { tickLower: position.tickLower, tickUpper: position.tickUpper };
  const since = trackOutOfRange(pool.currentTick, oldRange, args.outOfRangeSince, nowMs);
  if (!shouldRebalance(since, nowMs, settings.rebalanceDelaySec)) return { outOfRangeSince: since, plan: null };

  // AI Range / AI Swap / スマートレンジ / スマートスワップは MVP では従来型と同じ扱い（仕様書 4.2-5, 要確認）
  const noSwap = settings.rebalanceMode === RebalanceMode.NoSwap;
  const range = computeNewRange({
    currentTick: pool.currentTick,
    rangeWidthBps: args.rangeWidthBps,
    tickSpacing: pool.tickSpacing,
    mode: noSwap ? RebalanceMode.NoSwap : RebalanceMode.Standard,
    exitedAbove: pool.currentTick >= position.tickUpper,
  });
  const { amount0, amount1 } = amountsForLiquidity(position.liquidity, pool.currentTick, oldRange);
  const swap = noSwap ? null : swapToRatio({ amount0, amount1, currentTick: pool.currentTick, range });
  return { outOfRangeSince: since, plan: { positionId: position.positionId, range, swap } };
}

/** プラン Vault は配分の leg のレンジ幅、カスタムは設定のレンジ幅 */
export function rangeWidthFor(poolId: Hex, settings: VaultSettings, legs: AllocationLeg[] | null): number {
  const leg = legs?.find((l) => l.poolId.toLowerCase() === poolId.toLowerCase());
  return leg?.rangeWidthBps ?? settings.rangeWidthBps;
}

// ---------------------------------------------------------------------------
// 初回配分（4.1 allocate）
// ---------------------------------------------------------------------------

export interface PlannedSwap {
  poolId: Hex;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
}

export type AllocationPlan =
  | { ok: true; swaps: PlannedSwap[]; actions: LegAction[]; legUsd: number[] }
  | { ok: false; reason: string };

/** 未配分の残高 = 残高 − 複利待ち */
export function idleBalances(vault: VaultState): Map<Address, bigint> {
  const out = new Map<Address, bigint>();
  for (const [t, b] of vault.balances) {
    const idle = b - (vault.pendingCompound.get(t) ?? 0n);
    if (idle > 0n) out.set(lc(t), idle);
  }
  return out;
}

export function planAllocation(args: {
  vault: VaultState;
  legs: AllocationLeg[];
  pools: Map<Hex, PoolState>;
  prices: PriceMap;
  minAllocateUsd: number;
  maxSlippageBps: number;
  /** スワップ手数料・価格影響の見込みに上乗せする余裕（bps） */
  bufferBps?: number;
}): AllocationPlan {
  const { vault, legs, pools, prices } = args;
  const bufferBps = args.bufferBps ?? 50;
  const idle = idleBalances(vault);

  // 配分の対象になるトークン（leg のプールに含まれるもの）だけを数える
  const legPools = legs.map((l) => {
    const p = pools.get(l.poolId.toLowerCase() as Hex) ?? pools.get(l.poolId);
    if (!p) throw new Error(`unknown pool ${l.poolId}`);
    return p;
  });
  const relevant = new Set<Address>();
  for (const p of legPools) {
    relevant.add(lc(p.token0));
    relevant.add(lc(p.token1));
  }
  const avail = new Map<Address, number>();
  let totalUsd = 0;
  for (const t of relevant) {
    const amt = Number(idle.get(t) ?? 0n);
    avail.set(t, amt);
    totalUsd += amt * priceOf(prices, t);
  }
  if (totalUsd < args.minAllocateUsd) return { ok: false, reason: `below_min_allocate:${totalUsd.toFixed(2)}` };

  // 各 leg の目標額と必要なトークン量
  const usable = totalUsd * (1 - (args.maxSlippageBps + bufferBps) / 10_000);
  const legRanges: { range: TickRange; positionId: bigint }[] = [];
  const need0: number[] = [];
  const need1: number[] = [];
  const demand = new Map<Address, number>();
  legs.forEach((leg, i) => {
    const pool = legPools[i]!;
    const existing = vault.positions.find((p) => p.active && p.poolId.toLowerCase() === leg.poolId.toLowerCase());
    const range = existing
      ? { tickLower: existing.tickLower, tickUpper: existing.tickUpper }
      : computeNewRange({
          currentTick: pool.currentTick,
          rangeWidthBps: leg.rangeWidthBps,
          tickSpacing: pool.tickSpacing,
          mode: RebalanceMode.Standard,
        });
    legRanges.push({ range, positionId: existing ? existing.positionId : NEW_POSITION });
    const target = (usable * leg.weightBps) / 10_000;
    const share0 = token0ValueShare(pool.currentTick, range);
    need0[i] = (target * share0) / priceOf(prices, pool.token0);
    need1[i] = (target * (1 - share0)) / priceOf(prices, pool.token1);
    demand.set(lc(pool.token0), (demand.get(lc(pool.token0)) ?? 0) + need0[i]!);
    demand.set(lc(pool.token1), (demand.get(lc(pool.token1)) ?? 0) + need1[i]!);
  });

  // 足りないトークンを余っているトークンからスワップする（leg のプールを使う）
  const swaps: PlannedSwap[] = [];
  const haircut = 1 - (args.maxSlippageBps + bufferBps) / 10_000;
  for (const [d, dem] of demand) {
    let deficit = dem - (avail.get(d) ?? 0);
    if (deficit <= dem * 1e-6) continue;
    const surplusTokens = [...relevant]
      .filter((s) => s !== d)
      .map((s) => ({ s, surplus: (avail.get(s) ?? 0) - (demand.get(s) ?? 0) }))
      .filter((x) => x.surplus > 0)
      .sort((a, b) => b.surplus * priceOf(prices, b.s) - a.surplus * priceOf(prices, a.s));
    for (const { s, surplus } of surplusTokens) {
      if (deficit <= dem * 1e-6) break;
      const pool = legPools.find(
        (p) => (lc(p.token0) === s && lc(p.token1) === d) || (lc(p.token0) === d && lc(p.token1) === s),
      );
      if (!pool) continue;
      const rate = (priceOf(prices, s) / priceOf(prices, d)) * haircut; // 1 単位の s で得られる d（控えめ）
      const amountIn = Math.min(surplus, deficit / rate);
      const out = amountIn * rate;
      if (amountIn < 1) continue;
      swaps.push({ poolId: pool.poolId, tokenIn: s, tokenOut: d, amountIn: BigInt(Math.floor(amountIn)) });
      avail.set(s, (avail.get(s) ?? 0) - amountIn);
      avail.set(d, (avail.get(d) ?? 0) + out);
      deficit -= out;
    }
  }

  // 足りない分は全 leg を同じ比率で縮める（配分比率を崩さないため）
  let factor = 1;
  for (const [t, dem] of demand) {
    if (dem > 0) factor = Math.min(factor, (avail.get(t) ?? 0) / dem);
  }
  if (factor <= 0.5) return { ok: false, reason: "no_swap_route" };

  const actions: LegAction[] = legs.map((_, i) => ({
    positionId: legRanges[i]!.positionId,
    tickLower: legRanges[i]!.range.tickLower,
    tickUpper: legRanges[i]!.range.tickUpper,
    amount0Desired: BigInt(Math.floor(need0[i]! * factor)),
    amount1Desired: BigInt(Math.floor(need1[i]! * factor)),
    // 最低量は 0（価格の操作はコントラクトの価格ずれチェックで防ぐ）
    amount0Min: 0n,
    amount1Min: 0n,
  }));
  const legUsd = legs.map((l) => (usable * factor * l.weightBps) / 10_000);
  return { ok: true, swaps, actions, legUsd };
}

// ---------------------------------------------------------------------------
// 配分ズレ（4.3）
// ---------------------------------------------------------------------------

export function evaluateDrift(args: {
  vault: VaultState;
  legs: AllocationLeg[];
  pools: Map<Hex, PoolState>;
  prices: PriceMap;
  thresholdBps: number;
}) {
  const driftLegs = args.legs.map((leg) => {
    const pool = args.pools.get(leg.poolId.toLowerCase() as Hex) ?? args.pools.get(leg.poolId);
    if (!pool) throw new Error(`unknown pool ${leg.poolId}`);
    let usd = 0;
    for (const p of args.vault.positions) {
      if (!p.active || p.poolId.toLowerCase() !== leg.poolId.toLowerCase()) continue;
      const a = amountsForLiquidity(p.liquidity, pool.currentTick, { tickLower: p.tickLower, tickUpper: p.tickUpper });
      usd += Number(a.amount0) * priceOf(args.prices, pool.token0) + Number(a.amount1) * priceOf(args.prices, pool.token1);
    }
    return { poolId: leg.poolId, targetBps: leg.weightBps, valueUsd: BigInt(Math.floor(usd * 1e6)) };
  });
  return {
    needsAdjustment: needsDriftAdjustment(driftLegs, args.thresholdBps),
    drift: computeDrift(driftLegs),
  };
}
