import pg from "pg";
import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import type { JobRecord } from "../types.js";
import type { KeeperStore } from "./store.js";

/** PostgreSQL 実装（apps/api/db/migrations/002_keeper_state.sql） */
export class PgStore implements KeeperStore {
  constructor(private readonly pool: pg.Pool) {}

  static connect(url: string): PgStore {
    return new PgStore(new pg.Pool({ connectionString: url }));
  }

  async recordJob(r: JobRecord) {
    await this.pool.query(
      `INSERT INTO keeper_jobs (job_type, chain, vault_address, vault_id, tx_hash, result, reason, details)
       VALUES ($1, $2, $3, (SELECT id FROM vaults WHERE chain = $2 AND address = $3), $4, $5, $6, $7)`,
      [r.jobType, r.chain, r.vault?.toLowerCase() ?? null, r.txHash, r.result, r.reason, JSON.stringify(r.details, bigintReplacer)],
    );
  }

  async getOutOfRangeSince(chain: Chain, vault: Address, positionId: bigint) {
    const res = await this.pool.query<{ since: Date | null }>(
      `SELECT out_of_range_since AS since FROM keeper_position_state
       WHERE chain = $1 AND vault_address = $2 AND position_index = $3`,
      [chain, vault.toLowerCase(), positionId.toString()],
    );
    return res.rows[0]?.since ? res.rows[0].since.getTime() : null;
  }

  async setOutOfRangeSince(chain: Chain, vault: Address, positionId: bigint, since: number | null) {
    await this.pool.query(
      `INSERT INTO keeper_position_state (chain, vault_address, position_index, out_of_range_since)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (chain, vault_address, position_index) DO UPDATE SET out_of_range_since = EXCLUDED.out_of_range_since`,
      [chain, vault.toLowerCase(), positionId.toString(), since === null ? null : new Date(since)],
    );
  }

  async getFailureCount(chain: Chain, vault: Address) {
    const res = await this.pool.query<{ n: number }>(
      `SELECT consecutive_failures AS n FROM keeper_vault_state WHERE chain = $1 AND vault_address = $2`,
      [chain, vault.toLowerCase()],
    );
    return res.rows[0]?.n ?? 0;
  }

  async setFailureCount(chain: Chain, vault: Address, count: number) {
    await this.pool.query(
      `INSERT INTO keeper_vault_state (chain, vault_address, consecutive_failures) VALUES ($1, $2, $3)
       ON CONFLICT (chain, vault_address) DO UPDATE SET consecutive_failures = EXCLUDED.consecutive_failures, updated_at = now()`,
      [chain, vault.toLowerCase(), count],
    );
  }

  async isVaultDisabled(chain: Chain, vault: Address) {
    const res = await this.pool.query(
      `SELECT 1 FROM keeper_vault_state WHERE chain = $1 AND vault_address = $2 AND disabled_at IS NOT NULL`,
      [chain, vault.toLowerCase()],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async disableVault(chain: Chain, vault: Address, reason: string) {
    await this.pool.query(
      `INSERT INTO keeper_vault_state (chain, vault_address, disabled_at, disabled_reason) VALUES ($1, $2, now(), $3)
       ON CONFLICT (chain, vault_address) DO UPDATE SET disabled_at = now(), disabled_reason = EXCLUDED.disabled_reason, updated_at = now()`,
      [chain, vault.toLowerCase(), reason],
    );
  }
}

function bigintReplacer(_k: string, v: unknown) {
  return typeof v === "bigint" ? v.toString() : v;
}
