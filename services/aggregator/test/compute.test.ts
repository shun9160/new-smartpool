import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import { computeVaultDay, oracleUsdToMicro, type PositionDay, type TokenPrice } from "../src/daily/compute.js";

const T0 = "0x2222222222222222222222222222222222222222" as Address; // 18 桁, 2000 ドル
const T1 = "0x3333333333333333333333333333333333333333" as Address; // USDC 6 桁
const prices = new Map<string, TokenPrice>([
  [T0, { decimals: 18, priceMicroUsd: 2_000_000_000n }],
  [T1, { decimals: 6, priceMicroUsd: 1_000_000n }],
]);
const E18 = 10n ** 18n;

function pos(over: Partial<PositionDay>): PositionDay {
  return {
    positionIndex: 0, token0: T0, token1: T1, activeAtEnd: true,
    amount0: 0n, amount1: 0n, unclaimed0: 0n, unclaimed1: 0n, inRange: true,
    unclaimedStart: { unclaimed0: 0n, unclaimed1: 0n }, collected0: 0n, collected1: 0n,
    ...over,
  };
}

describe("computeVaultDay", () => {
  it("values positions and computes fees = end - start + collected, with user share", () => {
    const r = computeVaultDay({
      positions: [
        // 1 ETH + 1000 USDC。未回収は 0.001 ETH → 0.003 ETH、その日に 2 USDC 回収
        pos({ amount0: E18, amount1: 1_000_000_000n, unclaimedStart: { unclaimed0: E18 / 1000n, unclaimed1: 0n }, unclaimed0: (3n * E18) / 1000n, collected1: 2_000_000n }),
      ],
      prices,
      othersBps: 3000,
      previousCumulative: 10_000_000n,
      netDepositUsd: 3_000_000_000n,
      rangeSamples: { inRange: 18, total: 24 },
    });
    expect(r.positionValueUsd).toBe(3_000_000_000n); // 2000 + 1000
    expect(r.fees24hUsd).toBe(6_000_000n); // 0.002 ETH = 4 ドル + 2 USDC
    expect(r.fees24hUserUsd).toBe(4_200_000n); // 70%
    expect(r.cumulativeEarningsUsd).toBe(14_200_000n);
    expect(r.netDepositUsd).toBe(3_000_000_000n);
    expect(r.inRangeRatio).toBe(0.75);
  });

  it("treats a position closed during the day as zero at the end (collected counts) and new positions as starting from zero", () => {
    const r = computeVaultDay({
      positions: [
        pos({ positionIndex: 0, activeAtEnd: false, amount0: E18, unclaimed0: E18, unclaimedStart: { unclaimed0: 0n, unclaimed1: 1_000_000n }, collected1: 3_000_000n }),
        pos({ positionIndex: 1, unclaimedStart: null, unclaimed1: 500_000n, amount1: 10_000_000n, inRange: false }),
      ],
      prices,
      othersBps: 0,
      previousCumulative: 0n,
      netDepositUsd: 0n,
      rangeSamples: { inRange: 0, total: 0 },
    });
    expect(r.positionValueUsd).toBe(10_000_000n); // 閉じたポジションは含めない
    expect(r.fees24hUsd).toBe(2_000_000n + 500_000n); // (0 - 1 + 3) USDC + 0.5 USDC
    expect(r.inRangeRatio).toBe(0); // サンプルが無いので日末の状態（開いている 1 本がレンジ外）
  });

  it("throws when a price is missing", () => {
    expect(() =>
      computeVaultDay({ positions: [pos({ amount0: 1n })], prices: new Map(), othersBps: 0, previousCumulative: 0n, netDepositUsd: 0n, rangeSamples: { inRange: 0, total: 0 } }),
    ).toThrow(/no price/);
  });

  it("converts oracle 1e18 USD to microUSD", () => {
    expect(oracleUsdToMicro(2_000n * E18)).toBe(2_000_000_000n);
  });
});
