import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";

export interface AggregatorChainConfig {
  chain: Chain;
  /** 先頭が主、残りが予備 */
  rpcUrls: string[];
  factory: Address;
  registry: Address;
  feeDistributor: Address;
  oracle: Address;
  v3PositionManager: Address;
  /** Factory・Registry をデプロイしたブロック（ここから取り込む） */
  startBlock: string;
}

export interface AggregatorConfig {
  chains: AggregatorChainConfig[];
  databaseUrl: string;
  indexer: { chunkSize: bigint; confirmations: bigint; addressBatch: number; intervalMs: number };
  daily: { intervalMs: number; cutoffMs: number };
  rangeSampleIntervalMs: number;
  /** 想定APRのリバランス・スワップ費用（年率。要確認） */
  rebalanceCostRatio: number;
}

function req(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`missing env ${key}`);
  return v;
}

/** 環境変数から読む。AGGREGATOR_CHAINS は AggregatorChainConfig[] の JSON */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AggregatorConfig {
  const chains = JSON.parse(req(env, "AGGREGATOR_CHAINS")) as AggregatorChainConfig[];
  if (!Array.isArray(chains) || chains.length === 0) throw new Error("AGGREGATOR_CHAINS must be a non-empty array");
  for (const c of chains) {
    if (!c.rpcUrls?.length) throw new Error(`chain ${c.chain}: rpcUrls required`);
    if (c.startBlock === undefined) throw new Error(`chain ${c.chain}: startBlock required`);
  }
  return {
    chains,
    databaseUrl: req(env, "DATABASE_URL"),
    indexer: {
      chunkSize: BigInt(env.AGGREGATOR_CHUNK_SIZE ?? "2000"),
      // Base / Robinhood Chain（L2）想定。巻き戻りの実績を見て調整（要確認）
      confirmations: BigInt(env.AGGREGATOR_CONFIRMATIONS ?? "10"),
      addressBatch: Number(env.AGGREGATOR_ADDRESS_BATCH ?? "500"),
      intervalMs: 30_000,
    },
    // 00:00 UTC を過ぎたら 10 分ごとに確認し、2 時間たっても集計できない Vault は failed にする
    daily: { intervalMs: 600_000, cutoffMs: Number(env.AGGREGATOR_DAILY_CUTOFF_MS ?? String(2 * 3600_000)) },
    rangeSampleIntervalMs: 3600_000,
    rebalanceCostRatio: Number(env.AGGREGATOR_REBALANCE_COST_RATIO ?? "0"),
  };
}
