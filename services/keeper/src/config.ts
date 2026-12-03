import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";

export interface ChainConfig {
  chain: Chain;
  chainId: number;
  /** 先頭が主、残りが予備（RPC が応答しないときに切り替える） */
  rpcUrls: string[];
  factory: Address;
  registry: Address;
  oracle: Address;
  v3PositionManager: Address;
}

export interface KeeperConfig {
  chains: ChainConfig[];
  databaseUrl: string | undefined;
  /** これを超えるガス代のときは回収・複利を後回しにする（リバランスは続ける） */
  gasPriceCapWei: bigint;
  /** keeper アドレスのガス残高の下限 */
  minGasBalanceWei: bigint;
  /** 手数料回収の下限（USD, 1e18 = 1 USD） */
  minCollectUsd: bigint;
  /** 初回配分を行う最低額（USD, 1e18 = 1 USD） */
  minAllocateUsd: bigint;
  driftThresholdBps: number;
  retry: { maxAttempts: number; delayMs: number };
  /** 同じ Vault でこの回数連続失敗したら自動操作を止める */
  failureLimit: number;
  intervals: { rebalanceMs: number; allocateMs: number; dailyMs: number; healthMs: number };
  telegram: { botToken: string; chatId: string } | undefined;
}

function req(env: NodeJS.ProcessEnv, key: string): string {
  const v = env[key];
  if (!v) throw new Error(`missing env ${key}`);
  return v;
}

/**
 * 環境変数から読む。KEEPER_CHAINS は ChainConfig[] の JSON。
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): KeeperConfig {
  const chains = JSON.parse(req(env, "KEEPER_CHAINS")) as ChainConfig[];
  if (!Array.isArray(chains) || chains.length === 0) throw new Error("KEEPER_CHAINS must be a non-empty array");
  for (const c of chains) {
    if (!c.rpcUrls?.length) throw new Error(`chain ${c.chain}: rpcUrls required`);
  }
  return {
    chains,
    databaseUrl: env.DATABASE_URL,
    gasPriceCapWei: BigInt(env.KEEPER_GAS_PRICE_CAP_WEI ?? "1000000000"), // 1 gwei（L2 前提、要調整）
    minGasBalanceWei: BigInt(env.KEEPER_MIN_GAS_BALANCE_WEI ?? "5000000000000000"), // 0.005 ETH
    minCollectUsd: BigInt(env.KEEPER_MIN_COLLECT_USD ?? "1000000000000000000"), // 1 USD
    minAllocateUsd: BigInt(env.KEEPER_MIN_ALLOCATE_USD ?? "10000000000000000000"), // 10 USD
    driftThresholdBps: Number(env.KEEPER_DRIFT_THRESHOLD_BPS ?? "1000"), // 10 ポイント（要確認）
    retry: { maxAttempts: 3, delayMs: 60_000 },
    failureLimit: 3,
    intervals: { rebalanceMs: 60_000, allocateMs: 60_000, dailyMs: 86_400_000, healthMs: 300_000 },
    telegram:
      env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID
        ? { botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID }
        : undefined,
  };
}
