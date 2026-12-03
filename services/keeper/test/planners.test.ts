import { describe, expect, it } from "vitest";
import { RebalanceMode, isInRange } from "@smartpool/shared";
import { planAllocation, planRebalance, evaluateDrift } from "../src/jobs/planners.js";
import { NEW_POSITION, type PositionState } from "../src/types.js";
import { POOL1, POOL2, USDC, WBTC, WETH, pool, settings, vault } from "./fakes.js";

const pos = (over: Partial<PositionState> = {}): PositionState => ({
  positionId: 0n, poolId: POOL1, tokenId: 1n, tickLower: -300, tickUpper: 300, active: true, liquidity: 10n ** 18n, ...over,
});

describe("planRebalance", () => {
  const p = pool(POOL1, USDC, WETH, 500); // レンジ外（上）
  it("waits for the rebalance delay", () => {
    const r1 = planRebalance({ position: pos(), pool: p, settings: settings(), rangeWidthBps: 600, outOfRangeSince: null, nowMs: 1_000 });
    expect(r1.outOfRangeSince).toBe(1_000);
    expect(r1.plan).toBeNull();
    const r2 = planRebalance({ position: pos(), pool: p, settings: settings(), rangeWidthBps: 600, outOfRangeSince: 1_000, nowMs: 1_000 + 3_600_000 });
    expect(r2.plan).not.toBeNull();
    expect(isInRange(500, r2.plan!.range)).toBe(true);
    // 上に抜けたので手持ちは token1 だけ → token1 を売る
    expect(r2.plan!.swap?.zeroForOne).toBe(false);
  });
  it("resets when back in range", () => {
    const r = planRebalance({ position: pos(), pool: pool(POOL1, USDC, WETH, 0), settings: settings(), rangeWidthBps: 600, outOfRangeSince: 5, nowMs: 1e12 });
    expect(r.outOfRangeSince).toBeNull();
    expect(r.plan).toBeNull();
  });
  it("no-swap mode places a one-sided range without swapping", () => {
    const r = planRebalance({
      position: pos(), pool: p, settings: settings({ rebalanceMode: RebalanceMode.NoSwap, rebalanceDelaySec: 0 }),
      rangeWidthBps: 600, outOfRangeSince: null, nowMs: 1,
    });
    expect(r.plan!.swap).toBeNull();
    expect(r.plan!.range.tickUpper).toBeLessThanOrEqual(500);
  });
});

describe("planAllocation", () => {
  // USDC: 6 桁, 1 USD → 1e-6 USD/単位。WETH: 18 桁, 3000 USD。WBTC: 8 桁, 60000 USD
  const prices = new Map([
    [USDC.toLowerCase() as `0x${string}`, 1e-6],
    [WETH.toLowerCase() as `0x${string}`, 3000e-18],
    [WBTC.toLowerCase() as `0x${string}`, 60000e-8],
  ]);
  const legs = [
    { poolId: POOL1, weightBps: 6000, rangeWidthBps: 600 },
    { poolId: POOL2, weightBps: 4000, rangeWidthBps: 1000 },
  ];
  // 価格に合わせた tick（token1/token0 の最小単位比）
  const tickEth = Math.round(Math.log((1e-6) / 3000e-18) / Math.log(1.0001)); // USDC(t0)/WETH(t1)
  const tickBtc = Math.round(Math.log((1e-6) / 60000e-8) / Math.log(1.0001)); // USDC(t0)/WBTC(t1)
  const pools = new Map([
    [POOL1.toLowerCase() as `0x${string}`, pool(POOL1, USDC, WETH, tickEth)],
    [POOL2.toLowerCase() as `0x${string}`, pool(POOL2, USDC, WBTC, tickBtc)],
  ]);

  it("swaps a single-token deposit into each leg by weight", () => {
    const v = vault({ balances: new Map([[USDC.toLowerCase() as `0x${string}`, 10_000n * 10n ** 6n]]) });
    const plan = planAllocation({ vault: v, legs, pools, prices, minAllocateUsd: 10, maxSlippageBps: 100 });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.swaps.map((s) => s.tokenOut).sort()).toEqual([WETH.toLowerCase(), WBTC.toLowerCase()].sort());
    expect(plan.actions.every((a) => a.positionId === NEW_POSITION)).toBe(true);
    const leg0 = Number(plan.actions[0]!.amount0Desired) * 1e-6 + Number(plan.actions[0]!.amount1Desired) * 3000e-18;
    const leg1 = Number(plan.actions[1]!.amount0Desired) * 1e-6 + Number(plan.actions[1]!.amount1Desired) * 60000e-8;
    expect(leg0 / (leg0 + leg1)).toBeCloseTo(0.6, 2);
    // 使う USDC はスワップ分 + 各 leg の USDC 側を足しても入金額以下
    const usdcUsed = plan.swaps.reduce((a, s) => a + s.amountIn, 0n) + plan.actions[0]!.amount0Desired + plan.actions[1]!.amount0Desired;
    expect(usdcUsed).toBeLessThanOrEqual(10_000n * 10n ** 6n);
  });

  it("adds to an existing position in the same pool", () => {
    const v = vault({
      balances: new Map([[USDC.toLowerCase() as `0x${string}`, 10_000n * 10n ** 6n]]),
      positions: [pos({ positionId: 3n, poolId: POOL1, tickLower: tickEth - 300, tickUpper: tickEth + 300 })],
    });
    const plan = planAllocation({ vault: v, legs, pools, prices, minAllocateUsd: 10, maxSlippageBps: 100 });
    expect(plan.ok && plan.actions[0]!.positionId).toBe(3n);
  });

  it("ignores pending compound and skips small amounts", () => {
    const usdc = USDC.toLowerCase() as `0x${string}`;
    const v = vault({ balances: new Map([[usdc, 100n * 10n ** 6n]]), pendingCompound: new Map([[usdc, 95n * 10n ** 6n]]) });
    const plan = planAllocation({ vault: v, legs, pools, prices, minAllocateUsd: 10, maxSlippageBps: 100 });
    expect(plan).toEqual({ ok: false, reason: "below_min_allocate:5.00" });
  });

  it("fails when there is no swap route", () => {
    const v = vault({ balances: new Map([[WETH.toLowerCase() as `0x${string}`, 10n ** 18n]]) });
    // WBTC を得る経路（WETH/WBTC プール）がない
    const plan = planAllocation({ vault: v, legs: [{ poolId: POOL2, weightBps: 10000, rangeWidthBps: 600 }, ], pools, prices, minAllocateUsd: 10, maxSlippageBps: 100 });
    expect(plan.ok).toBe(false);
  });
});

describe("evaluateDrift", () => {
  it("detects drift between legs", () => {
    const pools = new Map([
      [POOL1.toLowerCase() as `0x${string}`, pool(POOL1, USDC, WETH, 0)],
      [POOL2.toLowerCase() as `0x${string}`, pool(POOL2, USDC, WBTC, 0)],
    ]);
    const prices = new Map([
      [USDC.toLowerCase() as `0x${string}`, 1],
      [WETH.toLowerCase() as `0x${string}`, 1],
      [WBTC.toLowerCase() as `0x${string}`, 1],
    ]);
    const v = vault({
      positions: [
        pos({ positionId: 0n, poolId: POOL1, liquidity: 9n * 10n ** 18n }),
        pos({ positionId: 1n, poolId: POOL2, liquidity: 1n * 10n ** 18n }),
      ],
    });
    const legs = [
      { poolId: POOL1, weightBps: 5000, rangeWidthBps: 600 },
      { poolId: POOL2, weightBps: 5000, rangeWidthBps: 600 },
    ];
    expect(evaluateDrift({ vault: v, legs, pools, prices, thresholdBps: 1000 }).needsAdjustment).toBe(true);
  });
});
