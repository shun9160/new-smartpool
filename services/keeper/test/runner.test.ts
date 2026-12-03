import { describe, expect, it } from "vitest";
import { allocationHash, VaultMode } from "@smartpool/shared";
import { Executor } from "../src/executor.js";
import { KeeperJobs } from "../src/jobs/runner.js";
import { MemoryStore } from "../src/store/store.js";
import { StaticPlanSource } from "../src/chain/planSource.js";
import { FakeGateway, FakeNotifier, POOL1, USDC, VAULT, WETH, pool, settings, vault } from "./fakes.js";

function setup(now = 0) {
  const gw = new FakeGateway();
  gw.prices.set(USDC.toLowerCase(), 1e-6);
  gw.prices.set(WETH.toLowerCase(), 3000e-18);
  const tick = Math.round(Math.log(1e-6 / 3000e-18) / Math.log(1.0001));
  gw.pools.set(POOL1.toLowerCase(), pool(POOL1, USDC, WETH, tick));
  const store = new MemoryStore();
  const notifier = new FakeNotifier();
  const ex = new Executor(gw, store, notifier, { maxAttempts: 3, retryDelayMs: 0, failureLimit: 3, gasPriceCapWei: 10n ** 9n, sleep: async () => {} });
  const legs = [{ poolId: POOL1, weightBps: 10000, rangeWidthBps: 600 }];
  const plans = new StaticPlanSource(new Map([[allocationHash(legs).toLowerCase(), legs]]));
  let t = now;
  const jobs = new KeeperJobs(gw, ex, store, plans, notifier, {
    minCollectUsd: 10n ** 18n, minAllocateUsd: 10n * 10n ** 18n, driftThresholdBps: 1000, minGasBalanceWei: 10n ** 16n,
  }, () => t);
  return { gw, store, notifier, ex, jobs, tick, legs, advance: (ms: number) => (t += ms) };
}

describe("KeeperJobs", () => {
  it("rebalances an out-of-range position after the delay and attaches slippage limits", async () => {
    const { gw, store, jobs, tick, advance } = setup();
    gw.vaults.set(VAULT, vault({
      positions: [{ positionId: 0n, poolId: POOL1, tokenId: 1n, tickLower: tick + 1000, tickUpper: tick + 1600, active: true, liquidity: 10n ** 15n }],
    }));
    await jobs.runRebalance();
    expect(gw.calls).toHaveLength(0);
    expect(await store.getOutOfRangeSince("base", VAULT, 0n)).toBe(0);
    advance(3_600_000);
    await jobs.runRebalance();
    expect(gw.calls).toHaveLength(1);
    const [positionId, lower, upper, swap] = gw.calls[0]!.args as [bigint, number, number, { amountIn: bigint; minAmountOut: bigint }];
    expect(positionId).toBe(0n);
    expect(lower).toBeLessThanOrEqual(tick);
    expect(upper).toBeGreaterThan(tick);
    expect(swap.amountIn).toBeGreaterThan(0n);
    expect(swap.minAmountOut).toBeGreaterThan(0n);
    expect(await store.getOutOfRangeSince("base", VAULT, 0n)).toBeNull();
  });

  it("skips paused vaults", async () => {
    const { gw, jobs, tick } = setup();
    gw.vaults.set(VAULT, vault({
      paused: true, settings: settings({ rebalanceDelaySec: 0 }),
      positions: [{ positionId: 0n, poolId: POOL1, tokenId: 1n, tickLower: tick + 1000, tickUpper: tick + 1600, active: true, liquidity: 10n ** 15n }],
    }));
    await jobs.runRebalance();
    expect(gw.calls).toHaveLength(0);
  });

  it("allocates plan vaults with idle balance", async () => {
    const { gw, jobs, legs } = setup();
    gw.vaults.set(VAULT, vault({
      mode: VaultMode.PlanDiversified, allocationHash: allocationHash(legs),
      balances: new Map([[USDC.toLowerCase() as `0x${string}`, 1_000n * 10n ** 6n]]),
    }));
    await jobs.runAllocate();
    expect(gw.calls[0]!.fn).toBe("allocate");
    const [sentLegs, swaps] = gw.calls[0]!.args as [unknown, { minAmountOut: bigint }[]];
    expect(sentLegs).toEqual(legs);
    expect(swaps).toHaveLength(1);
  });

  it("skips plan vaults whose plan is unknown", async () => {
    const { gw, store, jobs } = setup();
    gw.vaults.set(VAULT, vault({
      mode: VaultMode.PlanDiversified, allocationHash: "0x1111111111111111111111111111111111111111111111111111111111111111",
      balances: new Map([[USDC.toLowerCase() as `0x${string}`, 1_000n * 10n ** 6n]]),
    }));
    await jobs.runAllocate();
    expect(gw.calls).toHaveLength(0);
    expect(store.jobs[0]!.reason).toBe("plan_not_found");
  });

  it("collects only above the minimum and compounds when enabled", async () => {
    const { gw, jobs, tick } = setup();
    gw.vaults.set(VAULT, vault({
      positions: [
        { positionId: 0n, poolId: POOL1, tokenId: 1n, tickLower: tick - 300, tickUpper: tick + 300, active: true, liquidity: 1n },
        { positionId: 1n, poolId: POOL1, tokenId: 2n, tickLower: tick - 300, tickUpper: tick + 300, active: true, liquidity: 1n },
      ],
    }));
    gw.fees.set("1", { fee0: 500_000n, fee1: 0n }); // 0.5 USD
    gw.fees.set("2", { fee0: 2_000_000n, fee1: 0n }); // 2 USD
    await jobs.runCollect();
    expect(gw.calls.map((c) => [c.fn, c.args[0]])).toEqual([["collect", 1n], ["compound", 1n]]);
  });

  it("health check flags low gas and stops collect", async () => {
    const { gw, ex, jobs, notifier } = setup();
    gw.balance = 1n;
    expect(await jobs.runHealth()).toEqual({ rpcOk: true, lowGas: true });
    expect(ex.lowGasBalance).toBe(true);
    expect(notifier.messages.some((m) => m.level === "warn")).toBe(true);
    gw.rpcDown = true;
    expect((await jobs.runHealth()).rpcOk).toBe(false);
  });
});
