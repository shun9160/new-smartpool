import type { Address, Hex } from "viem";
import type { Chain, Protocol, VaultMode, VaultSettings } from "@smartpool/shared";

export type JobType = "allocate" | "rebalance" | "collect" | "compound" | "drift" | "health";
export type JobResult = "success" | "failed" | "skipped" | "simulated_revert";

export interface PoolState {
  poolId: Hex;
  protocol: Protocol;
  token0: Address;
  token1: Address;
  fee: number;
  tickSpacing: number;
  pool: Address;
  enabled: boolean;
  /** 現在の tick（V4 は参照 V3 プールの値） */
  currentTick: number;
}

export interface PositionState {
  positionId: bigint;
  poolId: Hex;
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  active: boolean;
  liquidity: bigint;
}

export interface VaultState {
  chain: Chain;
  address: Address;
  owner: Address;
  paused: boolean;
  mode: VaultMode;
  allocationHash: Hex;
  settings: VaultSettings;
  positions: PositionState[];
  /** トラッキング中のトークンの残高 */
  balances: Map<Address, bigint>;
  pendingCompound: Map<Address, bigint>;
}

export interface SwapParams {
  poolId: Hex;
  tokenIn: Address;
  amountIn: bigint;
  minAmountOut: bigint;
}

export interface LegAction {
  positionId: bigint;
  tickLower: number;
  tickUpper: number;
  amount0Desired: bigint;
  amount1Desired: bigint;
  amount0Min: bigint;
  amount1Min: bigint;
}

export interface JobRecord {
  chain: Chain;
  jobType: JobType;
  vault: Address | null;
  txHash: Hex | null;
  result: JobResult;
  reason: string | null;
  details: Record<string, unknown>;
}

export const NEW_POSITION = (1n << 256n) - 1n;
export const ZERO_SWAP: SwapParams = {
  poolId: "0x0000000000000000000000000000000000000000000000000000000000000000",
  tokenIn: "0x0000000000000000000000000000000000000000",
  amountIn: 0n,
  minAmountOut: 0n,
};
