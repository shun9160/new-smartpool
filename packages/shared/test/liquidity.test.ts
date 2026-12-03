import { describe, expect, it } from "vitest";
import { amountsForLiquidity, computeNewRange, RebalanceMode, swapToRatio, token0ValueShare } from "../src/index.js";

describe("liquidity", () => {
  it("geometric-center range is 50/50 by value", () => {
    expect(token0ValueShare(0, { tickLower: -600, tickUpper: 600 })).toBeCloseTo(0.5, 9);
    expect(token0ValueShare(10_000, { tickLower: 9_400, tickUpper: 10_600 })).toBeCloseTo(0.5, 9);
  });
  it("out of range is one-sided", () => {
    expect(token0ValueShare(-700, { tickLower: -600, tickUpper: 600 })).toBe(1);
    expect(token0ValueShare(600, { tickLower: -600, tickUpper: 600 })).toBe(0);
  });
  it("amounts for liquidity", () => {
    const below = amountsForLiquidity(10n ** 18n, -1000, { tickLower: -600, tickUpper: 600 });
    expect(below.amount1).toBe(0n);
    expect(below.amount0).toBeGreaterThan(0n);
  });
  it("swap to ratio", () => {
    const range = computeNewRange({ currentTick: 0, rangeWidthBps: 600, tickSpacing: 60, mode: RebalanceMode.Standard });
    const s = swapToRatio({ amount0: 1000n * 10n ** 18n, amount1: 0n, currentTick: 0, range });
    expect(s?.zeroForOne).toBe(true);
    const share = token0ValueShare(0, range);
    const expected = (1 - share) * 1000 * 0.995;
    expect(Number(s!.amountIn) / 1e18).toBeCloseTo(expected, 3);
    expect(swapToRatio({ amount0: 0n, amount1: 0n, currentTick: 0, range })).toBeNull();
  });
});
