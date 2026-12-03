import { describe, expect, it } from "vitest";
import {
  activeDays,
  allocationHash,
  computeNewRange,
  dailyFeesAccrued,
  earningsSeries,
  estimatedPositionApr,
  formatMicroUsd,
  isInRange,
  minAmountOut,
  monthlyAverage,
  needsDriftAdjustment,
  parseUsd,
  planDriftAdjustment,
  poolFullRangeApr,
  realizedApr,
  RebalanceMode,
  shouldRebalance,
  splitByWeights,
  splitFees,
  toMicroUsd,
  trackOutOfRange,
  v3PoolId,
  concentrationMultiplier,
} from "../src/index.js";

const usd = (n: number) => BigInt(Math.round(n * 1e6));

describe("usd", () => {
  it("converts token amounts", () => {
    // 1.5 ETH @ 3000 USD
    expect(toMicroUsd(1_500_000_000_000_000_000n, 18, usd(3000))).toBe(usd(4500));
    // 12.34 USDC
    expect(toMicroUsd(12_340_000n, 6, usd(1))).toBe(usd(12.34));
  });
  it("formats and parses", () => {
    expect(formatMicroUsd(usd(12.5))).toBe("12.500000");
    expect(formatMicroUsd(-1n)).toBe("-0.000001");
    expect(parseUsd("12.5")).toBe(usd(12.5));
  });
});

describe("metrics (7.1)", () => {
  it("daily fee accrued", () => {
    expect(dailyFeesAccrued({ unclaimedStart: 100n, unclaimedEnd: 30n, collectedDuringDay: 120n })).toBe(50n);
  });
  it("active days / monthly average", () => {
    const d = activeDays(new Date("2026-11-01T23:00:00Z"), new Date("2026-11-10T01:00:00Z"));
    expect(d).toBe(10);
    expect(monthlyAverage(usd(100), d)).toBe(usd(300));
    expect(monthlyAverage(usd(100), 0)).toBe(0n);
  });
  it("estimated position APR uses 7d window and flags reference", () => {
    const fees = [usd(1), usd(1), usd(1)];
    const vals = [usd(1000), usd(1000), usd(1000)];
    const r = estimatedPositionApr(fees, vals);
    expect(r.days).toBe(3);
    expect(r.isReference).toBe(true);
    expect(r.apr).toBeCloseTo((3 / 1000) * (365 / 3), 9);
    const full = estimatedPositionApr(Array(10).fill(usd(2)), Array(10).fill(usd(1000)));
    expect(full.isReference).toBe(false);
    expect(full.apr).toBeCloseTo((14 / 1000) * (365 / 7), 9);
  });
  it("realized APR over 30d", () => {
    const r = realizedApr(Array(30).fill(usd(1)), Array(30).fill(usd(1000)));
    expect(r.apr).toBeCloseTo(0.365, 9);
  });
  it("pool full range APR", () => {
    expect(poolFullRangeApr(usd(100), usd(1_000_000))).toBeCloseTo(0.0365, 9);
  });
  it("earnings series", () => {
    const s = earningsSeries([
      { date: "a", earnings24h: usd(1), deposits: usd(100), withdrawals: 0n },
      { date: "b", earnings24h: usd(2), deposits: 0n, withdrawals: usd(10) },
    ]);
    expect(s[1]).toEqual({ date: "b", cumulativeEarnings: usd(3), netDeposit: usd(90) });
  });
});

describe("allocation", () => {
  const legs = [
    { poolId: v3PoolId("0x1111111111111111111111111111111111111111"), weightBps: 6000, rangeWidthBps: 600 },
    { poolId: v3PoolId("0x2222222222222222222222222222222222222222"), weightBps: 4000, rangeWidthBps: 300 },
  ];
  it("hash is deterministic and order sensitive", () => {
    expect(allocationHash(legs)).toBe(allocationHash([...legs]));
    expect(allocationHash(legs)).not.toBe(allocationHash([legs[1]!, legs[0]!]));
  });
  it("rejects bad weights", () => {
    expect(() => allocationHash([{ ...legs[0]!, weightBps: 5000 }])).toThrow();
  });
  it("splits deposit exactly", () => {
    const parts = splitByWeights(1_000_001n, legs);
    expect(parts.reduce((a, b) => a + b, 0n)).toBe(1_000_001n);
    expect(parts[0]).toBe(600_001n);
  });
});

describe("rebalance (4.2)", () => {
  it("tracks out of range and delay", () => {
    const r = { tickLower: -100, tickUpper: 100 };
    expect(isInRange(100, r)).toBe(false);
    const since = trackOutOfRange(150, r, null, 1000);
    expect(since).toBe(1000);
    expect(trackOutOfRange(150, r, since, 5000)).toBe(1000);
    expect(trackOutOfRange(0, r, since, 5000)).toBeNull();
    expect(shouldRebalance(1000, 1000 + 3600_000, 3600)).toBe(true);
    expect(shouldRebalance(1000, 1000 + 3599_000, 3600)).toBe(false);
    expect(shouldRebalance(null, 1e12, 0)).toBe(false);
  });
  it("centers new range around price", () => {
    const r = computeNewRange({ currentTick: 1234, rangeWidthBps: 600, tickSpacing: 10, mode: RebalanceMode.Standard });
    expect(isInRange(1234, r)).toBe(true);
    expect(r.tickLower % 10).toBe(0);
    expect(r.tickUpper % 10).toBe(0);
    expect(r.tickUpper - r.tickLower).toBeGreaterThanOrEqual(590);
  });
  it("no-swap mode is one sided", () => {
    const above = computeNewRange({ currentTick: 1234, rangeWidthBps: 600, tickSpacing: 10, mode: RebalanceMode.NoSwap, exitedAbove: true });
    expect(above.tickUpper).toBeLessThanOrEqual(1234);
    const below = computeNewRange({ currentTick: 1234, rangeWidthBps: 600, tickSpacing: 10, mode: RebalanceMode.NoSwap, exitedAbove: false });
    expect(below.tickLower).toBeGreaterThan(1234);
  });
  it("min amount out", () => {
    expect(minAmountOut(10_000n, 50)).toBe(9_950n);
  });
  it("concentration multiplier grows as range narrows", () => {
    expect(concentrationMultiplier(300)).toBeGreaterThan(concentrationMultiplier(1000));
  });
});

describe("drift (4.3)", () => {
  it("detects and plans adjustment", () => {
    const legs = [
      { poolId: "A", targetBps: 5000, valueUsd: usd(700) },
      { poolId: "B", targetBps: 5000, valueUsd: usd(300) },
    ];
    expect(needsDriftAdjustment(legs)).toBe(true);
    expect(planDriftAdjustment(legs, usd(1000))).toEqual([{ fromPoolId: "A", toPoolId: "B", amountUsd: usd(200) }]);
    expect(planDriftAdjustment(legs, usd(50))[0]!.amountUsd).toBe(usd(50));
    expect(needsDriftAdjustment([{ poolId: "A", targetBps: 5000, valueUsd: usd(550) }, { poolId: "B", targetBps: 5000, valueUsd: usd(450) }])).toBe(false);
  });
});

describe("fees (3.4)", () => {
  it("sum always equals collected amount, dust to user", () => {
    for (const amount of [0n, 1n, 7n, 999_999n, 10n ** 18n + 3n]) {
      const s = splitFees(amount, [
        { recipient: "safe", bps: 1500 },
        { recipient: "agency", bps: 333 },
      ]);
      expect(s.user + s.others.reduce((a, o) => a + o.amount, 0n)).toBe(amount);
    }
  });
});
