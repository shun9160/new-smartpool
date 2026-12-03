/** 対象チェーン（仕様書 1. 前提） */
export type Chain = "base" | "robinhood";
export const CHAINS: readonly Chain[] = ["base", "robinhood"] as const;

/** DEXプロトコル */
export type Protocol = "v3" | "v4";

/** コントラクト上の Protocol enum と同じ並び */
export const PROTOCOL_ID: Record<Protocol, number> = { v3: 0, v4: 1 };

/** 運用モード（Vault.setMode の mode と同じ並び） */
export enum VaultMode {
  Custom = 0,
  PlanDiversified = 1, // おまかせ分散プラン
  PlanPair = 2, // ペア別おまかせ
}

/** リバランスモード（設定画面: 従来型／スマートレンジ／スマートスワップ／スワップなし） */
export enum RebalanceMode {
  Standard = 0,
  SmartRange = 1,
  SmartSwap = 2,
  NoSwap = 3,
}

/** Vault の区分（一般・VIP・Connector会員）。値は Registry の category id */
export enum VaultCategory {
  General = 0,
  Vip = 1,
  Connector = 2,
}

/** Vault 設定（チェーン上 VaultSettings と同じ項目） */
export interface VaultSettings {
  compound: boolean;
  rebalanceMode: RebalanceMode;
  aiRange: boolean;
  aiSwap: boolean;
  /** レンジ幅（bps, 例 300 = 3%） */
  rangeWidthBps: number;
  /** リバランス遅延（秒, 0〜48h） */
  rebalanceDelaySec: number;
}

/** プランの1ペア分の配分（チェーン上 AllocationLeg と同じ） */
export interface AllocationLeg {
  /** V3はプールアドレスを bytes32 に左詰め0で入れたもの、V4は PoolId */
  poolId: `0x${string}`;
  /** 配分（bps, 合計 10000） */
  weightBps: number;
  /** レンジ幅（bps） */
  rangeWidthBps: number;
}

/** USD は 1e6 倍した整数（小数第6位まで）で扱う */
export type MicroUsd = bigint;
export const USD_DECIMALS = 6;
export const MICRO_USD_PER_USD = 1_000_000n;
