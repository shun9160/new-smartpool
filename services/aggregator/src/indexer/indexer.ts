import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import { decodeLog, sortEvents, type EmitterKind, type IndexedEvent, type RawLog } from "./decode.js";
import type { IndexStore } from "./pgIndexStore.js";

/** ログの取得元。本番は viem 実装、テストは偽物 */
export interface LogSource {
  latestBlock(): Promise<bigint>;
  /** addresses のどれかが出したログ（ブロック時刻つき） */
  getLogs(addresses: Address[], fromBlock: bigint, toBlock: bigint): Promise<RawLog[]>;
  /** ブロック時刻（ミリ秒, UTC） */
  blockTimestamp(block: bigint): Promise<number>;
}

export interface IndexerConfig {
  chain: Chain;
  factory: Address;
  registry: Address;
  feeDistributor: Address;
  /** 最初に取り込むブロック（Factory・Registry のデプロイ時点） */
  startBlock: bigint;
  /** 1 回に取り込むブロック数 */
  chunkSize: bigint;
  /** これだけ新しいブロックは取り込まない（巻き戻り対策） */
  confirmations: bigint;
  /** 1 回の getLogs に入れる Vault アドレスの数 */
  addressBatch: number;
}

export interface IndexResult {
  fromBlock: bigint;
  toBlock: bigint;
  events: number;
  warnings: string[];
}

/**
 * チェーンのイベントを DB に取り込む。1 チャンク = 1 トランザクション（取り込み済みブロックも同時に進める）
 * なので、途中で落ちても同じ範囲をやり直すだけで二重にはならない。
 */
export class Indexer {
  constructor(
    private readonly source: LogSource,
    private readonly store: IndexStore,
    private readonly cfg: IndexerConfig,
  ) {}

  /** 1 チャンク分進める。追いついていれば null */
  async step(): Promise<IndexResult | null> {
    const { cfg } = this;
    const cursor = await this.store.getCursor(cfg.chain);
    const from = cursor === null ? cfg.startBlock : cursor + 1n;
    const head = (await this.source.latestBlock()) - cfg.confirmations;
    if (head < from) return null;
    const to = from + cfg.chunkSize - 1n < head ? from + cfg.chunkSize - 1n : head;

    const kindOf = new Map<string, EmitterKind>([
      [cfg.factory.toLowerCase(), "factory"],
      [cfg.registry.toLowerCase(), "registry"],
      [cfg.feeDistributor.toLowerCase(), "feeDistributor"],
    ]);
    const events: IndexedEvent[] = [];
    const take = (logs: RawLog[]) => {
      for (const log of logs) {
        const kind = kindOf.get(log.address.toLowerCase());
        if (!kind) continue;
        const e = decodeLog(log, kind);
        if (e) events.push(e);
      }
    };

    // 1. Factory / Registry / FeeDistributor。ここで見つかった新しい Vault も同じ範囲で読む
    take(await this.source.getLogs([cfg.factory, cfg.registry, cfg.feeDistributor], from, to));
    const vaults = new Set((await this.store.listVaults(cfg.chain)).map((v) => v.toLowerCase() as Address));
    for (const e of events) if (e.type === "VaultCreated") vaults.add(e.vault);
    for (const v of vaults) kindOf.set(v, "vault");

    // 2. Vault（アドレス数が多いので分けて取る）
    const list = [...vaults];
    for (let i = 0; i < list.length; i += cfg.addressBatch) {
      take(await this.source.getLogs(list.slice(i, i + cfg.addressBatch), from, to));
    }

    const sorted = sortEvents(events);
    const warnings = await this.store.applyChunk(cfg.chain, sorted, to);
    return { fromBlock: from, toBlock: to, events: sorted.length, warnings };
  }

  /** 取り込み済みの最後のブロックの時刻（まだ何も取り込んでいなければ null）。日次集計はこれが日末を過ぎてから行う */
  async indexedThrough(): Promise<number | null> {
    const cursor = await this.store.getCursor(this.cfg.chain);
    return cursor === null ? null : this.source.blockTimestamp(cursor);
  }

  /** 追いつくまで進める（1 回の実行で最大 maxSteps チャンク） */
  async catchUp(maxSteps = 100): Promise<IndexResult[]> {
    const results: IndexResult[] = [];
    for (let i = 0; i < maxSteps; i++) {
      const r = await this.step();
      if (!r) break;
      results.push(r);
    }
    return results;
  }
}
