import type { Address, Hex } from "viem";
import { RebalanceMode, VaultMode, type VaultSettings } from "@smartpool/shared";
import type { ChainGateway, Limits, Simulation, VaultWriteFunction } from "../src/chain/gateway.js";
import type { PoolState, VaultState } from "../src/types.js";
import type { Notifier } from "../src/notifier.js";

export const USDC = "0x00000000000000000000000000000000000000aa" as Address; // token0
export const WETH = "0x00000000000000000000000000000000000000bb" as Address; // token1
export const WBTC = "0x00000000000000000000000000000000000000cc" as Address;
export const POOL1 = "0x0000000000000000000000000000000000000000000000000000000000000001" as Hex;
export const POOL2 = "0x0000000000000000000000000000000000000000000000000000000000000002" as Hex;
export const VAULT = "0x000000000000000000000000000000000000beef" as Address;

export function settings(over: Partial<VaultSettings> = {}): VaultSettings {
  return { compound: true, rebalanceMode: RebalanceMode.Standard, aiRange: false, aiSwap: false, rangeWidthBps: 600, rebalanceDelaySec: 3600, ...over };
}

export function pool(poolId: Hex, token0: Address, token1: Address, currentTick = 0): PoolState {
  return { poolId, protocol: "v3", token0, token1, fee: 500, tickSpacing: 10, pool: token0, enabled: true, currentTick };
}

export function vault(over: Partial<VaultState> = {}): VaultState {
  return {
    chain: "base", address: VAULT, owner: "0x0000000000000000000000000000000000000001", paused: false,
    mode: VaultMode.Custom, allocationHash: "0x0000000000000000000000000000000000000000000000000000000000000000",
    settings: settings(), positions: [], balances: new Map(), pendingCompound: new Map(), ...over,
  };
}

export class FakeNotifier implements Notifier {
  messages: { level: string; message: string }[] = [];
  async notify(level: "info" | "warn" | "error", message: string) {
    this.messages.push({ level, message });
  }
}

export class FakeGateway implements ChainGateway {
  readonly chain = "base" as const;
  readonly keeperAddress = "0x00000000000000000000000000000000000000ee" as Address;
  vaults = new Map<Address, VaultState>();
  pools = new Map<string, PoolState>();
  /** 最小単位あたりの USD 価格 */
  prices = new Map<string, number>();
  limits: Limits = { maxSlippageBps: 100, maxDeviationBps: 200, allocationToleranceBps: 200, maxOpsPerDay: 50 };
  fees = new Map<string, { fee0: bigint; fee1: bigint }>();
  gas = 10n ** 8n;
  balance = 10n ** 18n;
  rpcDown = false;
  /** simulate の結果を順に返す（空なら成功） */
  simResults: Simulation[] = [];
  /** send の結果（true = 成功, false = revert, Error = 例外） */
  sendResults: (boolean | Error)[] = [];
  calls: { vault: Address; fn: VaultWriteFunction; args: readonly unknown[] }[] = [];
  sent: unknown[] = [];

  async listVaults() {
    return [...this.vaults.keys()];
  }
  async getVaultState(v: Address) {
    return this.vaults.get(v)!;
  }
  async getPool(id: Hex) {
    return this.pools.get(id.toLowerCase())!;
  }
  async getLimits() {
    return this.limits;
  }
  async quote(poolId: Hex, tokenIn: Address, amountIn: bigint) {
    const p = this.pools.get(poolId.toLowerCase())!;
    const out = tokenIn.toLowerCase() === p.token0.toLowerCase() ? p.token1 : p.token0;
    return BigInt(Math.floor((Number(amountIn) * this.prices.get(tokenIn.toLowerCase())!) / this.prices.get(out.toLowerCase())!));
  }
  async valueUsd(token: Address, amount: bigint) {
    return BigInt(Math.floor(Number(amount) * this.prices.get(token.toLowerCase())! * 1e18));
  }
  async unclaimedFees(_v: Address, tokenId: bigint) {
    return this.fees.get(tokenId.toString()) ?? { fee0: 0n, fee1: 0n };
  }
  async blockNumber() {
    if (this.rpcDown) throw new Error("timeout");
    return 1n;
  }
  async gasBalance() {
    return this.balance;
  }
  async gasPrice() {
    return this.gas;
  }
  async simulate(vault: Address, fn: VaultWriteFunction, args: readonly unknown[]): Promise<Simulation> {
    this.calls.push({ vault, fn, args });
    return this.simResults.shift() ?? { ok: true, request: { vault, fn, args } };
  }
  async send(request: unknown): Promise<Hex> {
    this.sent.push(request);
    const r = this.sendResults.shift() ?? true;
    if (r instanceof Error) throw r;
    return (r ? "0x01" : "0x02") as Hex;
  }
  async waitForReceipt(hash: Hex) {
    return hash === "0x01";
  }
}
