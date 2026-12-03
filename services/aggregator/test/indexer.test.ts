import { describe, expect, it } from "vitest";
import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import { Indexer, type IndexerConfig } from "../src/indexer/indexer.js";
import type { IndexedEvent } from "../src/indexer/decode.js";
import type { IndexStore } from "../src/indexer/pgIndexStore.js";
import { abis, DISTRIBUTOR, FACTORY, FakeLogSource, makeLog, OWNER, REGISTRY, TOKEN0, VAULT_A } from "./logs.js";

class MemoryIndexStore implements IndexStore {
  cursor: bigint | null = null;
  vaults: Address[] = [];
  applied: { events: IndexedEvent[]; toBlock: bigint }[] = [];
  async getCursor(_c: Chain) {
    return this.cursor;
  }
  async listVaults(_c: Chain) {
    return this.vaults;
  }
  async applyChunk(_c: Chain, events: IndexedEvent[], toBlock: bigint) {
    this.applied.push({ events, toBlock });
    for (const e of events) if (e.type === "VaultCreated") this.vaults.push(e.vault);
    this.cursor = toBlock;
    return [];
  }
}

const cfg: IndexerConfig = {
  chain: "base",
  factory: FACTORY,
  registry: REGISTRY,
  feeDistributor: DISTRIBUTOR,
  startBlock: 100n,
  chunkSize: 50n,
  confirmations: 5n,
  addressBatch: 2,
};

describe("Indexer", () => {
  it("does nothing until blocks are confirmed", async () => {
    const store = new MemoryIndexStore();
    const ix = new Indexer(new FakeLogSource(104n), store, cfg);
    expect(await ix.step()).toBeNull();
  });

  it("reads a new vault's events in the same chunk it was created, in log order", async () => {
    const VAULT_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as Address;
    const src = new FakeLogSource(200n, [
      makeLog(abis.vault, "Deposited", { token: TOKEN0, amount: 1n }, VAULT_A, 110n, 2),
      makeLog(abis.factory, "VaultCreated", { owner: OWNER, vault: VAULT_A }, FACTORY, 110n, 0),
      makeLog(abis.factory, "VaultCreated", { owner: OWNER, vault: VAULT_B }, FACTORY, 111n, 0),
      makeLog(abis.vault, "Withdrawn", { token: TOKEN0, amount: 1n }, VAULT_B, 111n, 4),
      // 対象外（KeeperSet）は落とす
      makeLog(abis.registry, "KeeperSet", { keeper: OWNER, allowed: true }, REGISTRY, 112n, 0),
    ]);
    const store = new MemoryIndexStore();
    const r = await new Indexer(src, store, cfg).step();
    expect(r).toMatchObject({ fromBlock: 100n, toBlock: 149n, events: 4 });
    expect(store.applied[0]!.events.map((e) => e.type)).toEqual(["VaultCreated", "Deposited", "VaultCreated", "Withdrawn"]);
  });

  it("advances chunk by chunk and stops at the confirmed head", async () => {
    const store = new MemoryIndexStore();
    const src = new FakeLogSource(230n);
    const results = await new Indexer(src, store, cfg).catchUp();
    expect(results.map((r) => [r.fromBlock, r.toBlock])).toEqual([
      [100n, 149n],
      [150n, 199n],
      [200n, 225n],
    ]);
    expect(store.cursor).toBe(225n);
    expect(await new Indexer(src, store, cfg).indexedThrough()).toBe(Date.UTC(2026, 11, 1) + 225 * 2000);
  });

  it("splits vault addresses into batches", async () => {
    const store = new MemoryIndexStore();
    store.vaults = ["0x01", "0x02", "0x03"].map((x) => x.padEnd(42, "0") as Address);
    store.cursor = 99n;
    const src = new FakeLogSource(120n);
    await new Indexer(src, store, cfg).step();
    // 1 回目は Factory/Registry/FeeDistributor、その後 Vault を 2 件ずつ
    expect(src.calls.map((c) => c.addresses.length)).toEqual([3, 2, 1]);
  });
});
