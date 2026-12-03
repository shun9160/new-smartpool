import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import type { JobRecord } from "../types.js";

/** Bot の状態と実行履歴の保存先（本番は PostgreSQL） */
export interface KeeperStore {
  recordJob(r: JobRecord): Promise<void>;
  getOutOfRangeSince(chain: Chain, vault: Address, positionId: bigint): Promise<number | null>;
  setOutOfRangeSince(chain: Chain, vault: Address, positionId: bigint, since: number | null): Promise<void>;
  getFailureCount(chain: Chain, vault: Address): Promise<number>;
  setFailureCount(chain: Chain, vault: Address, count: number): Promise<void>;
  isVaultDisabled(chain: Chain, vault: Address): Promise<boolean>;
  disableVault(chain: Chain, vault: Address, reason: string): Promise<void>;
}

const k = (...parts: (string | bigint)[]) => parts.map(String).join(":").toLowerCase();

export class MemoryStore implements KeeperStore {
  jobs: JobRecord[] = [];
  private oor = new Map<string, number>();
  private failures = new Map<string, number>();
  private disabled = new Map<string, string>();

  async recordJob(r: JobRecord) {
    this.jobs.push(r);
  }
  async getOutOfRangeSince(chain: Chain, vault: Address, positionId: bigint) {
    return this.oor.get(k(chain, vault, positionId)) ?? null;
  }
  async setOutOfRangeSince(chain: Chain, vault: Address, positionId: bigint, since: number | null) {
    if (since === null) this.oor.delete(k(chain, vault, positionId));
    else this.oor.set(k(chain, vault, positionId), since);
  }
  async getFailureCount(chain: Chain, vault: Address) {
    return this.failures.get(k(chain, vault)) ?? 0;
  }
  async setFailureCount(chain: Chain, vault: Address, count: number) {
    this.failures.set(k(chain, vault), count);
  }
  async isVaultDisabled(chain: Chain, vault: Address) {
    return this.disabled.has(k(chain, vault));
  }
  async disableVault(chain: Chain, vault: Address, reason: string) {
    this.disabled.set(k(chain, vault), reason);
  }
}
