import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  fallback,
  http,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { registryAbi, uniswapV3TwapOracleAbi, vaultAbi, vaultFactoryAbi, type Chain } from "@smartpool/shared";
import type { ChainConfig } from "../config.js";
import type { PoolState, PositionState, VaultState } from "../types.js";
import type { ChainGateway, Limits, Simulation, VaultWriteFunction } from "./gateway.js";

const v3PoolAbi = [
  {
    type: "function", name: "slot0", stateMutability: "view", inputs: [],
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" }, { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" }, { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" }, { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" },
    ],
  },
] as const;

const npmAbi = [
  {
    type: "function", name: "positions", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [
      { type: "uint96" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "uint24" },
      { type: "int24" }, { type: "int24" }, { name: "liquidity", type: "uint128" }, { type: "uint256" },
      { type: "uint256" }, { type: "uint128" }, { type: "uint128" },
    ],
  },
  {
    type: "function", name: "collect", stateMutability: "payable",
    inputs: [{
      name: "params", type: "tuple",
      components: [
        { name: "tokenId", type: "uint256" }, { name: "recipient", type: "address" },
        { name: "amount0Max", type: "uint128" }, { name: "amount1Max", type: "uint128" },
      ],
    }],
    outputs: [{ name: "amount0", type: "uint256" }, { name: "amount1", type: "uint256" }],
  },
] as const;

const erc20BalanceAbi = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;

const MAX_U128 = (1n << 128n) - 1n;
const PROTOCOLS = ["v3", "v4"] as const;

/** viem による ChainGateway。RPC は主・予備の fallback（仕様書 4.5「予備の RPC に切り替える」） */
export class ViemGateway implements ChainGateway {
  readonly chain: Chain;
  readonly keeperAddress: Address;
  private readonly pub: PublicClient;
  private readonly wallet: WalletClient;

  constructor(private readonly cfg: ChainConfig, private readonly account: Account) {
    this.chain = cfg.chain;
    this.keeperAddress = account.address;
    const transport = fallback(cfg.rpcUrls.map((u) => http(u, { retryCount: 1, timeout: 10_000 })), { rank: false });
    const chainDef = { id: cfg.chainId, name: cfg.chain, nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: cfg.rpcUrls } } };
    this.pub = createPublicClient({ chain: chainDef, transport }) as PublicClient;
    this.wallet = createWalletClient({ chain: chainDef, transport, account });
  }

  async listVaults(): Promise<Address[]> {
    const n = await this.pub.readContract({ address: this.cfg.factory, abi: vaultFactoryAbi, functionName: "vaultCount" });
    const out: Address[] = [];
    for (let i = 0n; i < n; i++) {
      out.push(await this.pub.readContract({ address: this.cfg.factory, abi: vaultFactoryAbi, functionName: "vaultAt", args: [i] }));
    }
    return out;
  }

  async getVaultState(vault: Address): Promise<VaultState> {
    const read = <F extends string>(functionName: F, args: readonly unknown[] = []) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this.pub.readContract({ address: vault, abi: vaultAbi, functionName: functionName as any, args: args as any }) as Promise<any>;
    const [owner, paused, mode, allocationHash, settings, count, tokens] = await Promise.all([
      read("owner"), read("paused"), read("mode"), read("allocationHash"), read("settings"),
      read("positionCount"), read("trackedTokens"),
    ]);
    const positions: PositionState[] = [];
    for (let i = 0n; i < (count as bigint); i++) {
      const p = await read("getPosition", [i]);
      let liquidity = 0n;
      if (p.active) {
        const pool = await this.getPoolInfo(p.poolId);
        if (pool.protocol === "v3") {
          const r = await this.pub.readContract({ address: this.cfg.v3PositionManager, abi: npmAbi, functionName: "positions", args: [p.tokenId] });
          liquidity = r[7];
        }
      }
      positions.push({ positionId: i, poolId: p.poolId, tokenId: p.tokenId, tickLower: p.tickLower, tickUpper: p.tickUpper, active: p.active, liquidity });
    }
    const balances = new Map<Address, bigint>();
    const pendingCompound = new Map<Address, bigint>();
    for (const t of tokens as Address[]) {
      const key = t.toLowerCase() as Address;
      balances.set(key, await this.pub.readContract({ address: t, abi: erc20BalanceAbi, functionName: "balanceOf", args: [vault] }));
      pendingCompound.set(key, await read("pendingCompound", [t]));
    }
    return {
      chain: this.chain, address: vault, owner, paused, mode: Number(mode), allocationHash,
      settings: {
        compound: settings.compound, rebalanceMode: settings.rebalanceMode, aiRange: settings.aiRange,
        aiSwap: settings.aiSwap, rangeWidthBps: settings.rangeWidthBps, rebalanceDelaySec: settings.rebalanceDelay,
      },
      positions, balances, pendingCompound,
    };
  }

  private async getPoolInfo(poolId: Hex) {
    const info = await this.pub.readContract({ address: this.cfg.registry, abi: registryAbi, functionName: "getPool", args: [poolId] });
    return { ...info, protocol: PROTOCOLS[info.protocol]! };
  }

  async getPool(poolId: Hex): Promise<PoolState> {
    const info = await this.getPoolInfo(poolId);
    let priceSource = await this.pub.readContract({ address: this.cfg.oracle, abi: uniswapV3TwapOracleAbi, functionName: "referencePool", args: [poolId] });
    if (priceSource === "0x0000000000000000000000000000000000000000") priceSource = info.pool;
    const slot0 = await this.pub.readContract({ address: priceSource, abi: v3PoolAbi, functionName: "slot0" });
    return {
      poolId, protocol: info.protocol, token0: info.token0, token1: info.token1, fee: info.fee,
      tickSpacing: info.tickSpacing, pool: info.pool, enabled: info.enabled, currentTick: slot0[1],
    };
  }

  async getLimits(): Promise<Limits> {
    const l = await this.pub.readContract({ address: this.cfg.registry, abi: registryAbi, functionName: "getLimits" });
    return { maxSlippageBps: l.maxSlippageBps, maxDeviationBps: l.maxDeviationBps, allocationToleranceBps: l.allocationToleranceBps, maxOpsPerDay: l.maxOpsPerDay };
  }

  quote(poolId: Hex, tokenIn: Address, amountIn: bigint) {
    return this.pub.readContract({ address: this.cfg.oracle, abi: uniswapV3TwapOracleAbi, functionName: "quote", args: [poolId, tokenIn, amountIn] });
  }

  valueUsd(token: Address, amount: bigint) {
    if (amount === 0n) return Promise.resolve(0n);
    return this.pub.readContract({ address: this.cfg.oracle, abi: uniswapV3TwapOracleAbi, functionName: "valueUsd", args: [token, amount] });
  }

  async unclaimedFees(vault: Address, tokenId: bigint) {
    // Vault を送信元にして collect を eth_call すると、未回収手数料が分かる（状態は変わらない）
    const { result } = await this.pub.simulateContract({
      address: this.cfg.v3PositionManager, abi: npmAbi, functionName: "collect", account: vault,
      args: [{ tokenId, recipient: vault, amount0Max: MAX_U128, amount1Max: MAX_U128 }],
    });
    return { fee0: result[0], fee1: result[1] };
  }

  blockNumber() {
    return this.pub.getBlockNumber();
  }
  gasBalance() {
    return this.pub.getBalance({ address: this.keeperAddress });
  }
  gasPrice() {
    return this.pub.getGasPrice();
  }

  async simulate(vault: Address, fn: VaultWriteFunction, args: readonly unknown[]): Promise<Simulation> {
    try {
      const { request } = await this.pub.simulateContract({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        address: vault, abi: vaultAbi, functionName: fn as any, args: args as any, account: this.account,
      });
      return { ok: true, request };
    } catch (e) {
      if (e instanceof BaseError) {
        const revert = e.walk((x) => x instanceof ContractFunctionRevertedError);
        if (revert instanceof ContractFunctionRevertedError) {
          const name = revert.data?.errorName ?? revert.reason ?? "reverted";
          const args = revert.data?.args?.map(String).join(",") ?? "";
          return { ok: false, kind: "revert", reason: args ? `${name}(${args})` : name };
        }
        return { ok: false, kind: "rpc", reason: e.shortMessage };
      }
      return { ok: false, kind: "rpc", reason: String(e) };
    }
  }

  send(request: unknown): Promise<Hex> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return this.wallet.writeContract(request as any);
  }

  async waitForReceipt(hash: Hex): Promise<boolean> {
    const r = await this.pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    return r.status === "success";
  }
}
