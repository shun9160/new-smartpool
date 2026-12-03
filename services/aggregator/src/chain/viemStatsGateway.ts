import { createPublicClient, fallback, http, type Address, type Hex, type PublicClient } from "viem";
import { amountsForLiquidity, isInRange, registryAbi, uniswapV3TwapOracleAbi, vaultAbi, type Chain } from "@smartpool/shared";
import { oracleUsdToMicro } from "../daily/compute.js";
import type { PositionChainState, StatsGateway } from "./statsGateway.js";

export interface StatsChainConfig {
  chain: Chain;
  rpcUrls: string[];
  registry: Address;
  oracle: Address;
  v3PositionManager: Address;
}

const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_U128 = (1n << 128n) - 1n;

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

const erc20DecimalsAbi = [
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
] as const;

interface ActivePosition {
  positionIndex: number;
  poolId: Hex;
  tokenId: bigint;
  tickLower: number;
  tickUpper: number;
  protocol: number;
  currentTick: number;
}

/** viem 実装（未検証: 実チェーン・フォークでの動作確認はまだ）。V4 のポジションは V4 アダプタと一緒に対応する */
export class ViemStatsGateway implements StatsGateway {
  readonly chain: Chain;
  private readonly pub: PublicClient;
  private readonly decimalsCache = new Map<string, number>();

  constructor(private readonly cfg: StatsChainConfig) {
    this.chain = cfg.chain;
    this.pub = createPublicClient({
      transport: fallback(cfg.rpcUrls.map((u) => http(u, { retryCount: 1, timeout: 10_000 })), { rank: false }),
    }) as PublicClient;
  }

  private async activePositions(vault: Address): Promise<ActivePosition[]> {
    const count = await this.pub.readContract({ address: vault, abi: vaultAbi, functionName: "positionCount" });
    const out: ActivePosition[] = [];
    const tickCache = new Map<string, number>();
    for (let i = 0n; i < count; i++) {
      const p = await this.pub.readContract({ address: vault, abi: vaultAbi, functionName: "getPosition", args: [i] });
      if (!p.active) continue;
      const info = await this.pub.readContract({ address: this.cfg.registry, abi: registryAbi, functionName: "getPool", args: [p.poolId] });
      let tick = tickCache.get(p.poolId);
      if (tick === undefined) {
        let source: Address = await this.pub.readContract({ address: this.cfg.oracle, abi: uniswapV3TwapOracleAbi, functionName: "referencePool", args: [p.poolId] });
        if (source === ZERO) source = info.pool;
        tick = (await this.pub.readContract({ address: source, abi: v3PoolAbi, functionName: "slot0" }))[1];
        tickCache.set(p.poolId, tick);
      }
      out.push({ positionIndex: Number(i), poolId: p.poolId, tokenId: p.tokenId, tickLower: p.tickLower, tickUpper: p.tickUpper, protocol: info.protocol, currentTick: tick });
    }
    return out;
  }

  async rangeStatus(vault: Address) {
    return (await this.activePositions(vault)).map((p) => ({
      positionIndex: p.positionIndex,
      inRange: isInRange(p.currentTick, { tickLower: p.tickLower, tickUpper: p.tickUpper }),
    }));
  }

  async readPositions(vault: Address): Promise<PositionChainState[]> {
    const out: PositionChainState[] = [];
    for (const p of await this.activePositions(vault)) {
      if (p.protocol !== 0) throw new Error(`V4 position ${vault}#${p.positionIndex} is not supported yet`);
      const r = await this.pub.readContract({ address: this.cfg.v3PositionManager, abi: npmAbi, functionName: "positions", args: [p.tokenId] });
      const range = { tickLower: p.tickLower, tickUpper: p.tickUpper };
      const { amount0, amount1 } = amountsForLiquidity(r[7], p.currentTick, range);
      // Vault を送信元にして collect を eth_call すると未回収手数料が分かる（状態は変わらない）
      const { result } = await this.pub.simulateContract({
        address: this.cfg.v3PositionManager, abi: npmAbi, functionName: "collect", account: vault,
        args: [{ tokenId: p.tokenId, recipient: vault, amount0Max: MAX_U128, amount1Max: MAX_U128 }],
      });
      out.push({ positionIndex: p.positionIndex, amount0, amount1, unclaimed0: result[0], unclaimed1: result[1], inRange: isInRange(p.currentTick, range) });
    }
    return out;
  }

  async tokenPrice(token: Address) {
    let decimals = this.decimalsCache.get(token.toLowerCase());
    if (decimals === undefined) {
      decimals = await this.pub.readContract({ address: token, abi: erc20DecimalsAbi, functionName: "decimals" });
      this.decimalsCache.set(token.toLowerCase(), decimals);
    }
    const valueE18 = await this.pub.readContract({
      address: this.cfg.oracle, abi: uniswapV3TwapOracleAbi, functionName: "valueUsd", args: [token, 10n ** BigInt(decimals)],
    });
    return { decimals, priceMicroUsd: oracleUsdToMicro(valueE18), source: `oracle:${this.cfg.oracle.toLowerCase()}` };
  }

  async othersBps(category: number) {
    const c = await this.pub.readContract({ address: this.cfg.registry, abi: registryAbi, functionName: "getCategoryConfig", args: [category] });
    return c.bps.reduce((a, b) => a + Number(b), 0);
  }
}
