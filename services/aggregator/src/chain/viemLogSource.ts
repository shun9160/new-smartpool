import { createPublicClient, fallback, http, type Address, type PublicClient } from "viem";
import type { RawLog } from "../indexer/decode.js";
import type { LogSource } from "../indexer/indexer.js";

/** viem 実装。RPC は先頭が主、残りが予備（未検証: 実チェーンでの動作確認はまだ） */
export class ViemLogSource implements LogSource {
  private readonly client: PublicClient;
  private readonly blockTime = new Map<bigint, number>();

  constructor(rpcUrls: string[]) {
    if (rpcUrls.length === 0) throw new Error("rpcUrls required");
    this.client = createPublicClient({ transport: fallback(rpcUrls.map((u) => http(u))) });
  }

  latestBlock() {
    return this.client.getBlockNumber();
  }

  async getLogs(addresses: Address[], fromBlock: bigint, toBlock: bigint): Promise<RawLog[]> {
    if (addresses.length === 0) return [];
    const logs = await this.client.getLogs({ address: addresses, fromBlock, toBlock });
    const out: RawLog[] = [];
    for (const l of logs) {
      if (l.blockNumber === null || l.logIndex === null || l.transactionHash === null) continue; // 未確定ログ
      out.push({
        address: l.address,
        topics: l.topics as RawLog["topics"],
        data: l.data,
        blockNumber: l.blockNumber,
        logIndex: l.logIndex,
        transactionHash: l.transactionHash,
        timestamp: await this.timestampOf(l.blockNumber),
      });
    }
    return out;
  }

  blockTimestamp(block: bigint) {
    return this.timestampOf(block);
  }

  private async timestampOf(block: bigint) {
    let t = this.blockTime.get(block);
    if (t === undefined) {
      const b = await this.client.getBlock({ blockNumber: block });
      t = Number(b.timestamp) * 1000;
      this.blockTime.set(block, t);
      if (this.blockTime.size > 10_000) this.blockTime.clear();
    }
    return t;
  }
}
