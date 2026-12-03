import type { Address, Hex } from "viem";
import type { AllocationLeg, Chain } from "@smartpool/shared";
import type { PoolState, VaultState } from "../types.js";

export interface Limits {
  maxSlippageBps: number;
  maxDeviationBps: number;
  allocationToleranceBps: number;
  maxOpsPerDay: number;
}

export type VaultWriteFunction = "allocate" | "rebalance" | "collect" | "compound";

export type Simulation =
  | { ok: true; request: unknown }
  /** revert: コントラクトが拒否（次の周期で再判定）。rpc: 通信の失敗（再試行する） */
  | { ok: false; kind: "revert" | "rpc"; reason: string };

/** チェーンとのやりとり。本番は viem 実装、テストは偽物に差し替える */
export interface ChainGateway {
  readonly chain: Chain;
  readonly keeperAddress: Address;

  listVaults(): Promise<Address[]>;
  getVaultState(vault: Address): Promise<VaultState>;
  getPool(poolId: Hex): Promise<PoolState>;
  getLimits(): Promise<Limits>;
  /** 一定時間平均価格での見込み受取額 */
  quote(poolId: Hex, tokenIn: Address, amountIn: bigint): Promise<bigint>;
  /** USD 評価額（1e18 = 1 USD） */
  valueUsd(token: Address, amount: bigint): Promise<bigint>;
  /** 未回収手数料（Vault をから collect を eth_call した結果） */
  unclaimedFees(vault: Address, tokenId: bigint): Promise<{ fee0: bigint; fee1: bigint }>;

  blockNumber(): Promise<bigint>;
  gasBalance(): Promise<bigint>;
  gasPrice(): Promise<bigint>;

  simulate(vault: Address, fn: VaultWriteFunction, args: readonly unknown[]): Promise<Simulation>;
  send(request: unknown): Promise<Hex>;
  /** true = 成功 */
  waitForReceipt(hash: Hex): Promise<boolean>;
}

/** プランの配分（allocationHash から引く。本番は DB の plan_versions） */
export interface PlanSource {
  getLegsByHash(hash: Hex): Promise<AllocationLeg[] | null>;
}
