import type { Address, Hex } from "viem";
import { allocationHash, VaultMode, type AllocationLeg } from "@smartpool/shared";
import type { ChainGateway, PlanSource } from "../chain/gateway.js";
import type { Executor } from "../executor.js";
import type { KeeperStore } from "../store/store.js";
import type { Notifier } from "../notifier.js";
import type { KeeperConfig } from "../config.js";
import { ZERO_SWAP, type PoolState, type SwapParams, type VaultState } from "../types.js";
import { evaluateDrift, planAllocation, planRebalance, rangeWidthFor, type PriceMap } from "./planners.js";

const ONE = 10n ** 18n;
const lc = <T extends string>(a: T) => a.toLowerCase() as T;

/**
 * ジョブ（仕様書 4.1）。1 チェーンにつき 1 インスタンス。
 */
export class KeeperJobs {
  constructor(
    private readonly gw: ChainGateway,
    private readonly executor: Executor,
    private readonly store: KeeperStore,
    private readonly plans: PlanSource,
    private readonly notifier: Notifier,
    private readonly cfg: Pick<KeeperConfig, "minCollectUsd" | "minAllocateUsd" | "driftThresholdBps" | "minGasBalanceWei">,
    private readonly now: () => number = Date.now,
  ) {}

  // ---- 共通 ----

  private async loadVaults(): Promise<VaultState[]> {
    const out: VaultState[] = [];
    for (const v of await this.gw.listVaults()) {
      if (await this.store.isVaultDisabled(this.gw.chain, v)) continue;
      out.push(await this.gw.getVaultState(v));
    }
    return out;
  }

  private async loadPools(ids: Iterable<Hex>): Promise<Map<Hex, PoolState>> {
    const m = new Map<Hex, PoolState>();
    for (const id of ids) {
      const k = lc(id);
      if (!m.has(k)) m.set(k, await this.gw.getPool(id));
    }
    return m;
  }

  private async prices(tokens: Iterable<Address>): Promise<PriceMap> {
    const m: PriceMap = new Map();
    for (const t of tokens) {
      const k = lc(t);
      if (m.has(k)) continue;
      const usd = await this.gw.valueUsd(t, ONE); // 最小単位 1e18 個分の USD（1e18 倍）
      m.set(k, Number(usd) / 1e36);
    }
    return m;
  }

  private async legsFor(vault: VaultState): Promise<AllocationLeg[] | null> {
    if (vault.mode === VaultMode.Custom) return null;
    const legs = await this.plans.getLegsByHash(vault.allocationHash);
    if (!legs) return null;
    // DB の配分がチェーン上のハッシュと一致しない場合は使わない
    return allocationHash(legs) === vault.allocationHash ? legs : null;
  }

  private async withSlippage(poolId: Hex, tokenIn: Address, amountIn: bigint, slippageBps: number): Promise<SwapParams> {
    const quoted = await this.gw.quote(poolId, tokenIn, amountIn);
    return { poolId, tokenIn, amountIn, minAmountOut: (quoted * BigInt(10_000 - slippageBps)) / 10_000n };
  }

  // ---- 初回配分 ----

  /** プラン Vault に未配分の残高があれば配分どおりにスワップしてポジションを作る */
  async runAllocate(): Promise<void> {
    const limits = await this.gw.getLimits();
    for (const vault of await this.loadVaults()) {
      if (vault.paused || vault.mode === VaultMode.Custom) continue;
      const legs = await this.legsFor(vault);
      if (!legs) {
        await this.store.recordJob({
          chain: this.gw.chain, jobType: "allocate", vault: vault.address, txHash: null,
          result: "skipped", reason: "plan_not_found", details: { allocationHash: vault.allocationHash },
        });
        continue;
      }
      const pools = await this.loadPools(legs.map((l) => l.poolId));
      const tokens = [...pools.values()].flatMap((p) => [p.token0, p.token1]);
      const prices = await this.prices(tokens);
      const plan = planAllocation({
        vault, legs, pools, prices,
        minAllocateUsd: Number(this.cfg.minAllocateUsd) / 1e18,
        maxSlippageBps: limits.maxSlippageBps,
      });
      if (!plan.ok) {
        if (!plan.reason.startsWith("below_min_allocate")) {
          await this.store.recordJob({
            chain: this.gw.chain, jobType: "allocate", vault: vault.address, txHash: null,
            result: "skipped", reason: plan.reason, details: {},
          });
        }
        continue;
      }
      const swaps: SwapParams[] = [];
      for (const s of plan.swaps) swaps.push(await this.withSlippage(s.poolId, s.tokenIn, s.amountIn, limits.maxSlippageBps));
      await this.executor.execute({
        job: "allocate", vault: vault.address, fn: "allocate",
        args: [legs, swaps, plan.actions],
        details: { legUsd: plan.legUsd, swaps: plan.swaps.length },
      });
    }
  }

  // ---- レンジ監視・リバランス ----

  async runRebalance(): Promise<void> {
    const limits = await this.gw.getLimits();
    for (const vault of await this.loadVaults()) {
      if (vault.paused) continue;
      const active = vault.positions.filter((p) => p.active);
      if (active.length === 0) continue;
      const legs = await this.legsFor(vault);
      const pools = await this.loadPools(active.map((p) => p.poolId));
      for (const pos of active) {
        const pool = pools.get(lc(pos.poolId))!;
        const prev = await this.store.getOutOfRangeSince(this.gw.chain, vault.address, pos.positionId);
        const { outOfRangeSince, plan } = planRebalance({
          position: pos, pool, settings: vault.settings,
          rangeWidthBps: rangeWidthFor(pos.poolId, vault.settings, legs),
          outOfRangeSince: prev, nowMs: this.now(),
        });
        if (outOfRangeSince !== prev) {
          await this.store.setOutOfRangeSince(this.gw.chain, vault.address, pos.positionId, outOfRangeSince);
        }
        if (!plan) continue;
        let swap = ZERO_SWAP;
        if (plan.swap) {
          const tokenIn = plan.swap.zeroForOne ? pool.token0 : pool.token1;
          swap = await this.withSlippage(pool.poolId, tokenIn, plan.swap.amountIn, limits.maxSlippageBps);
        }
        const res = await this.executor.execute({
          job: "rebalance", vault: vault.address, fn: "rebalance",
          args: [pos.positionId, plan.range.tickLower, plan.range.tickUpper, swap, 0n, 0n],
          details: { positionId: pos.positionId, currentTick: pool.currentTick, range: plan.range },
        });
        if (res === "success") await this.store.setOutOfRangeSince(this.gw.chain, vault.address, pos.positionId, null);
      }
    }
  }

  // ---- 手数料回収・複利 ----

  async runCollect(): Promise<void> {
    for (const vault of await this.loadVaults()) {
      if (vault.paused) continue;
      const active = vault.positions.filter((p) => p.active);
      const pools = await this.loadPools(active.map((p) => p.poolId));
      for (const pos of active) {
        const pool = pools.get(lc(pos.poolId))!;
        const { fee0, fee1 } = await this.gw.unclaimedFees(vault.address, pos.tokenId);
        const usd = (await this.gw.valueUsd(pool.token0, fee0)) + (await this.gw.valueUsd(pool.token1, fee1));
        if (usd < this.cfg.minCollectUsd) continue; // 回収額が下限を超えたものだけ
        const res = await this.executor.execute({
          job: "collect", vault: vault.address, fn: "collect", args: [pos.positionId],
          details: { positionId: pos.positionId, fee0, fee1, usd },
        });
        if (res === "success" && vault.settings.compound) {
          await this.executor.execute({
            job: "compound", vault: vault.address, fn: "compound", args: [pos.positionId],
            details: { positionId: pos.positionId },
          });
        }
      }
    }
  }

  // ---- 配分ズレ ----

  /**
   * 配分ズレを検知して記録・通知する。
   * 調整（一部解除 → スワップ → 追加）に必要な部分解除の関数がコントラクトに未実装のため、MVP では検知のみ。
   */
  async runDrift(): Promise<void> {
    for (const vault of await this.loadVaults()) {
      const legs = await this.legsFor(vault);
      if (!legs || vault.positions.every((p) => !p.active)) continue;
      const pools = await this.loadPools(legs.map((l) => l.poolId));
      const prices = await this.prices([...pools.values()].flatMap((p) => [p.token0, p.token1]));
      const r = evaluateDrift({ vault, legs, pools, prices, thresholdBps: this.cfg.driftThresholdBps });
      if (!r.needsAdjustment) continue;
      await this.store.recordJob({
        chain: this.gw.chain, jobType: "drift", vault: vault.address, txHash: null,
        result: "skipped", reason: "drift_detected_adjustment_not_implemented", details: { drift: r.drift },
      });
      await this.notifier.notify("warn", `[${this.gw.chain}] Vault ${vault.address} の配分ズレが閾値を超えています`);
    }
  }

  // ---- 健全性チェック ----

  /** RPC・ガス残高を確認し、異常なら通知して該当ジョブを止める */
  async runHealth(): Promise<{ rpcOk: boolean; lowGas: boolean }> {
    let rpcOk = true;
    let lowGas = false;
    try {
      await this.gw.blockNumber();
      const bal = await this.gw.gasBalance();
      lowGas = bal < this.cfg.minGasBalanceWei;
    } catch (e) {
      rpcOk = false;
      await this.notifier.notify("error", `[${this.gw.chain}] RPC が応答しません: ${String(e)}`);
    }
    if (lowGas && !this.executor.lowGasBalance) {
      await this.notifier.notify("warn", `[${this.gw.chain}] keeper ${this.gw.keeperAddress} のガス残高が下限を下回りました。回収・複利を止めます`);
    }
    if (rpcOk) this.executor.lowGasBalance = lowGas;
    await this.store.recordJob({
      chain: this.gw.chain, jobType: "health", vault: null, txHash: null,
      result: rpcOk && !lowGas ? "success" : "failed", reason: rpcOk ? (lowGas ? "low_gas_balance" : null) : "rpc_down",
      details: {},
    });
    return { rpcOk, lowGas };
  }
}
