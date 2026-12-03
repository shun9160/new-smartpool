import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import type { TokenPrice } from "../daily/compute.js";

/** 開いているポジションの今の状態 */
export interface PositionChainState {
  positionIndex: number;
  amount0: bigint;
  amount1: bigint;
  unclaimed0: bigint;
  unclaimed1: bigint;
  inRange: boolean;
}

/** 集計に必要なチェーンの読み取り。本番は viem 実装、テストは偽物 */
export interface StatsGateway {
  readonly chain: Chain;
  /** 開いているポジションの量・未回収手数料・レンジ内か */
  readPositions(vault: Address): Promise<PositionChainState[]>;
  /** レンジ内かどうかだけ（1 時間ごとのサンプル用。未回収手数料は読まない） */
  rangeStatus(vault: Address): Promise<{ positionIndex: number; inRange: boolean }[]>;
  /** トークン 1 枚の USD 価格と取得元（price_snapshots.source） */
  tokenPrice(token: Address): Promise<TokenPrice & { source: string }>;
  /** 区分ごとの持ち主以外の取り分の合計（bps） */
  othersBps(category: number): Promise<number>;
}
