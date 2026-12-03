import { decodeEventLog, type Address, type Hex } from "viem";
import { feeDistributorAbi, registryAbi, vaultAbi, vaultFactoryAbi } from "@smartpool/shared";

/** チェーンから取った生のログ（ブロック時刻つき） */
export interface RawLog {
  address: Address;
  topics: [Hex, ...Hex[]] | [];
  data: Hex;
  blockNumber: bigint;
  logIndex: number;
  transactionHash: Hex;
  /** ブロック時刻（ミリ秒, UTC） */
  timestamp: number;
}

export interface LogMeta {
  /** ログを出したコントラクト（小文字） */
  emitter: Address;
  txHash: Hex;
  logIndex: number;
  blockNumber: bigint;
  timestamp: number;
}

/** 取り込む対象のイベント。それ以外（管理系の設定変更など）は無視する */
export type IndexedEvent = LogMeta &
  (
    | { type: "VaultCreated"; owner: Address; vault: Address }
    | { type: "PoolSet"; poolId: Hex; info: PoolInfo }
    | { type: "VaultCategorySet"; vault: Address; category: number }
    | { type: "FeesDistributed"; vault: Address; token: Address; totalAmount: bigint; userShare: bigint; recipients: Address[]; others: bigint[] }
    | { type: "Deposited" | "Withdrawn"; token: Address; amount: bigint }
    | { type: "ModeSet"; mode: number; planId: bigint; planVersion: bigint; allocationHash: Hex }
    | { type: "SettingsUpdated"; settings: VaultSettingsLog }
    | { type: "PositionOpened"; positionId: bigint; poolId: Hex; tokenId: bigint; tickLower: number; tickUpper: number; amount0: bigint; amount1: bigint }
    | { type: "LiquidityAdded" | "PositionClosed" | "Compounded"; positionId: bigint; amount0: bigint; amount1: bigint }
    | { type: "Rebalanced"; oldPositionId: bigint; newPositionId: bigint; tickLower: number; tickUpper: number }
    | { type: "Swapped"; poolId: Hex; tokenIn: Address; amountIn: bigint; amountOut: bigint }
    | { type: "FeesCollected"; positionId: bigint; amount0: bigint; amount1: bigint }
    | { type: "Allocated"; allocationHash: Hex; legValues: bigint[] }
    | { type: "Paused" | "Unpaused"; account: Address }
    | { type: "FeeDistributionFailed"; token: Address; amount: bigint }
  );

export interface PoolInfo {
  protocol: number;
  token0: Address;
  token1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
  pool: Address;
  enabled: boolean;
}

export interface VaultSettingsLog {
  compound: boolean;
  rebalanceMode: number;
  aiRange: boolean;
  aiSwap: boolean;
  rangeWidthBps: number;
  rebalanceDelay: number;
}

/** どのコントラクトから来たログか（同じ名前のイベントを取り違えないため） */
export type EmitterKind = "factory" | "registry" | "feeDistributor" | "vault";

const ABI: Record<EmitterKind, readonly unknown[]> = {
  factory: vaultFactoryAbi,
  registry: registryAbi,
  feeDistributor: feeDistributorAbi,
  vault: vaultAbi,
};

const WANTED: Record<EmitterKind, ReadonlySet<string>> = {
  factory: new Set(["VaultCreated"]),
  registry: new Set(["PoolSet", "VaultCategorySet"]),
  feeDistributor: new Set(["FeesDistributed"]),
  vault: new Set([
    "Deposited", "Withdrawn", "ModeSet", "SettingsUpdated", "PositionOpened", "LiquidityAdded", "PositionClosed",
    "Rebalanced", "Swapped", "FeesCollected", "Compounded", "Allocated", "Paused", "Unpaused", "FeeDistributionFailed",
  ]),
};

const lower = (a: string) => a.toLowerCase() as Address;

/**
 * 生ログを IndexedEvent にする。対象外のイベント・知らないログは null。
 * アドレスはすべて小文字にそろえる（DB の CHECK に合わせる）。
 */
export function decodeLog(log: RawLog, kind: EmitterKind): IndexedEvent | null {
  let decoded: { eventName: string; args: Record<string, unknown> };
  try {
    decoded = decodeEventLog({ abi: ABI[kind] as never, topics: log.topics, data: log.data, strict: true }) as never;
  } catch {
    return null;
  }
  if (!WANTED[kind].has(decoded.eventName)) return null;
  const a = decoded.args;
  const meta: LogMeta = {
    emitter: lower(log.address),
    txHash: log.transactionHash,
    logIndex: log.logIndex,
    blockNumber: log.blockNumber,
    timestamp: log.timestamp,
  };
  const n = (v: unknown) => Number(v);
  switch (decoded.eventName) {
    case "VaultCreated":
      return { ...meta, type: "VaultCreated", owner: lower(a.owner as string), vault: lower(a.vault as string) };
    case "PoolSet": {
      const i = a.info as Record<string, unknown>;
      return {
        ...meta,
        type: "PoolSet",
        poolId: lower(a.poolId as string) as Hex,
        info: {
          protocol: n(i.protocol),
          token0: lower(i.token0 as string),
          token1: lower(i.token1 as string),
          fee: n(i.fee),
          tickSpacing: n(i.tickSpacing),
          hooks: lower(i.hooks as string),
          pool: lower(i.pool as string),
          enabled: i.enabled as boolean,
        },
      };
    }
    case "VaultCategorySet":
      return { ...meta, type: "VaultCategorySet", vault: lower(a.vault as string), category: n(a.category) };
    case "FeesDistributed":
      return {
        ...meta,
        type: "FeesDistributed",
        vault: lower(a.vault as string),
        token: lower(a.token as string),
        totalAmount: a.totalAmount as bigint,
        userShare: a.userShare as bigint,
        recipients: (a.recipients as string[]).map(lower),
        others: a.others as bigint[],
      };
    case "Deposited":
    case "Withdrawn":
      return { ...meta, type: decoded.eventName, token: lower(a.token as string), amount: a.amount as bigint };
    case "ModeSet":
      return {
        ...meta,
        type: "ModeSet",
        mode: n(a.mode),
        planId: a.planId as bigint,
        planVersion: a.planVersion as bigint,
        allocationHash: a.allocationHash as Hex,
      };
    case "SettingsUpdated": {
      const s = a.settings as Record<string, unknown>;
      return {
        ...meta,
        type: "SettingsUpdated",
        settings: {
          compound: s.compound as boolean,
          rebalanceMode: n(s.rebalanceMode),
          aiRange: s.aiRange as boolean,
          aiSwap: s.aiSwap as boolean,
          rangeWidthBps: n(s.rangeWidthBps),
          rebalanceDelay: n(s.rebalanceDelay),
        },
      };
    }
    case "PositionOpened":
      return {
        ...meta,
        type: "PositionOpened",
        positionId: a.positionId as bigint,
        poolId: lower(a.poolId as string) as Hex,
        tokenId: a.tokenId as bigint,
        tickLower: n(a.tickLower),
        tickUpper: n(a.tickUpper),
        amount0: a.amount0 as bigint,
        amount1: a.amount1 as bigint,
      };
    case "LiquidityAdded":
    case "PositionClosed":
    case "Compounded":
      return { ...meta, type: decoded.eventName, positionId: a.positionId as bigint, amount0: a.amount0 as bigint, amount1: a.amount1 as bigint };
    case "Rebalanced":
      return {
        ...meta,
        type: "Rebalanced",
        oldPositionId: a.oldPositionId as bigint,
        newPositionId: a.newPositionId as bigint,
        tickLower: n(a.tickLower),
        tickUpper: n(a.tickUpper),
      };
    case "Swapped":
      return {
        ...meta,
        type: "Swapped",
        poolId: lower(a.poolId as string) as Hex,
        tokenIn: lower(a.tokenIn as string),
        amountIn: a.amountIn as bigint,
        amountOut: a.amountOut as bigint,
      };
    case "FeesCollected":
      return { ...meta, type: "FeesCollected", positionId: a.positionId as bigint, amount0: a.amount0 as bigint, amount1: a.amount1 as bigint };
    case "Allocated":
      return { ...meta, type: "Allocated", allocationHash: a.allocationHash as Hex, legValues: a.legValues as bigint[] };
    case "Paused":
    case "Unpaused":
      return { ...meta, type: decoded.eventName, account: lower(a.account as string) };
    case "FeeDistributionFailed":
      return { ...meta, type: "FeeDistributionFailed", token: lower(a.token as string), amount: a.amount as bigint };
    default:
      return null;
  }
}

/** ブロック順・ログ順に並べる（同じチャンク内で VaultCreated → Vault のイベントの順を守る） */
export function sortEvents<T extends { blockNumber: bigint; logIndex: number }>(events: T[]): T[] {
  return [...events].sort((x, y) =>
    x.blockNumber === y.blockNumber ? x.logIndex - y.logIndex : x.blockNumber < y.blockNumber ? -1 : 1,
  );
}
