import type { Address } from "viem";
import type { ChainGateway, VaultWriteFunction } from "./chain/gateway.js";
import type { KeeperStore } from "./store/store.js";
import type { Notifier } from "./notifier.js";
import type { JobResult, JobType } from "./types.js";

export interface ExecutorOptions {
  maxAttempts: number;
  retryDelayMs: number;
  failureLimit: number;
  gasPriceCapWei: bigint;
  sleep?: (ms: number) => Promise<void>;
}

export interface ExecuteRequest {
  job: JobType;
  vault: Address;
  fn: VaultWriteFunction;
  args: readonly unknown[];
  details?: Record<string, unknown>;
}

/** ガス代が高いときに後回しにするジョブ（仕様書 4.4） */
const DEFERRABLE: ReadonlySet<JobType> = new Set(["collect", "compound"]);

/**
 * 取引の送り方（仕様書 4.4 / 4.5）
 * - 送信前に eth_call で試算し、失敗する取引は送らずに理由を記録する
 * - 同じ Vault への操作は同時に1つまで
 * - 失敗したら一定時間後に再試行（最大 maxAttempts 回）
 * - 同じ Vault で failureLimit 回連続失敗したら、その Vault の自動操作を止めて通知する
 * - ガス代が上限を超える／ガス残高が少ないときは回収・複利を後回しにする（リバランスは続ける）
 */
export class Executor {
  private readonly locks = new Set<string>();
  private readonly sleep: (ms: number) => Promise<void>;
  /** 健全性チェックがガス残高不足を検知したら true */
  lowGasBalance = false;

  constructor(
    private readonly gw: ChainGateway,
    private readonly store: KeeperStore,
    private readonly notifier: Notifier,
    private readonly opts: ExecutorOptions,
  ) {
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async execute(req: ExecuteRequest): Promise<JobResult> {
    const { chain } = this.gw;
    const record = (result: JobResult, reason: string | null, txHash: `0x${string}` | null = null) =>
      this.store.recordJob({ chain, jobType: req.job, vault: req.vault, txHash, result, reason, details: req.details ?? {} });

    if (await this.store.isVaultDisabled(chain, req.vault)) {
      await record("skipped", "vault_disabled");
      return "skipped";
    }
    if (DEFERRABLE.has(req.job)) {
      if (this.lowGasBalance) {
        await record("skipped", "low_gas_balance");
        return "skipped";
      }
      const gasPrice = await this.gw.gasPrice();
      if (gasPrice > this.opts.gasPriceCapWei) {
        await record("skipped", `gas_price_cap:${gasPrice}`);
        return "skipped";
      }
    }

    const lockKey = `${chain}:${req.vault.toLowerCase()}`;
    if (this.locks.has(lockKey)) {
      await record("skipped", "vault_busy");
      return "skipped";
    }
    this.locks.add(lockKey);
    try {
      return await this.attempt(req, record);
    } finally {
      this.locks.delete(lockKey);
    }
  }

  private async attempt(
    req: ExecuteRequest,
    record: (result: JobResult, reason: string | null, txHash?: `0x${string}` | null) => Promise<void>,
  ): Promise<JobResult> {
    const { chain } = this.gw;
    let lastReason = "unknown";
    for (let i = 1; i <= this.opts.maxAttempts; i++) {
      if (i > 1) await this.sleep(this.opts.retryDelayMs);
      const sim = await this.gw.simulate(req.vault, req.fn, req.args);
      if (!sim.ok && sim.kind === "revert") {
        // コントラクトの拒否（価格ずれ・上限など）はその回は実行せず、次の周期で再判定
        await record("simulated_revert", sim.reason);
        return "simulated_revert";
      }
      try {
        if (!sim.ok) throw new Error(`rpc: ${sim.reason}`);
        const hash = await this.gw.send(sim.request);
        const ok = await this.gw.waitForReceipt(hash);
        if (ok) {
          await this.store.setFailureCount(chain, req.vault, 0);
          await record("success", null, hash);
          return "success";
        }
        lastReason = `reverted:${hash}`;
      } catch (e) {
        lastReason = e instanceof Error ? e.message : String(e);
      }
      const failures = (await this.store.getFailureCount(chain, req.vault)) + 1;
      await this.store.setFailureCount(chain, req.vault, failures);
      if (failures >= this.opts.failureLimit) {
        await this.store.disableVault(chain, req.vault, `${req.job}: ${lastReason}`);
        await record("failed", `disabled_after_${failures}_failures: ${lastReason}`);
        await this.notifier.notify(
          "error",
          `[${chain}] Vault ${req.vault} の自動操作を停止しました（${failures}回連続失敗, ${req.job}）: ${lastReason}`,
        );
        return "failed";
      }
    }
    await record("failed", lastReason);
    return "failed";
  }
}
