import pg from "pg";
import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import type { IndexedEvent } from "./decode.js";

/** チェーン上の enum の並び → DB の enum */
const MODE = ["custom", "plan_diversified", "plan_pair"] as const;
const CATEGORY = ["general", "vip", "connector"] as const;
const PROTOCOL = ["v3", "v4"] as const;

const KIND: Partial<Record<IndexedEvent["type"], string>> = {
  Deposited: "deposit",
  Withdrawn: "withdraw",
  ModeSet: "mode_set",
  SettingsUpdated: "settings_updated",
  PositionOpened: "position_opened",
  LiquidityAdded: "liquidity_added",
  PositionClosed: "position_closed",
  Rebalanced: "rebalanced",
  Swapped: "swapped",
  FeesCollected: "fees_collected",
  FeesDistributed: "fees_distributed",
  Compounded: "compounded",
  Allocated: "allocated",
  Paused: "paused",
  Unpaused: "unpaused",
  FeeDistributionFailed: "fee_distribution_failed",
};

/** vault_events.data に入れない共通項目 */
const META_KEYS = new Set(["type", "emitter", "txHash", "logIndex", "blockNumber", "timestamp"]);

export function bigintReplacer(_k: string, v: unknown) {
  return typeof v === "bigint" ? v.toString() : v;
}

function enumAt<T extends readonly string[]>(values: T, i: number, what: string): T[number] {
  const v = values[i];
  if (v === undefined) throw new Error(`unknown ${what} ${i}`);
  return v;
}

export interface IndexStore {
  getCursor(chain: Chain): Promise<bigint | null>;
  listVaults(chain: Chain): Promise<Address[]>;
  /** イベントを順に反映し、同じトランザクションで取り込み済みブロックを進める。戻り値は警告 */
  applyChunk(chain: Chain, events: IndexedEvent[], toBlock: bigint): Promise<string[]>;
}

/** PostgreSQL 実装（001_init.sql / 003_indexer.sql） */
export class PgIndexStore implements IndexStore {
  constructor(private readonly pool: pg.Pool) {}

  async getCursor(chain: Chain) {
    const r = await this.pool.query<{ last_block: string }>(`SELECT last_block FROM indexer_cursors WHERE chain = $1`, [chain]);
    return r.rows[0] ? BigInt(r.rows[0].last_block) : null;
  }

  async listVaults(chain: Chain) {
    const r = await this.pool.query<{ address: Address }>(`SELECT address FROM vaults WHERE chain = $1 ORDER BY id`, [chain]);
    return r.rows.map((x) => x.address);
  }

  async applyChunk(chain: Chain, events: IndexedEvent[], toBlock: bigint) {
    const client = await this.pool.connect();
    const warnings: string[] = [];
    try {
      await client.query("BEGIN");
      for (const e of events) await applyEvent(client, chain, e, warnings);
      await client.query(
        `INSERT INTO indexer_cursors (chain, last_block, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (chain) DO UPDATE SET last_block = EXCLUDED.last_block, updated_at = now()`,
        [chain, toBlock.toString()],
      );
      await client.query("COMMIT");
      return warnings;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}

async function vaultId(c: pg.PoolClient, chain: Chain, address: Address): Promise<string | null> {
  const r = await c.query<{ id: string }>(`SELECT id FROM vaults WHERE chain = $1 AND address = $2`, [chain, address]);
  return r.rows[0]?.id ?? null;
}

async function applyEvent(c: pg.PoolClient, chain: Chain, e: IndexedEvent, warnings: string[]) {
  const at = new Date(e.timestamp);
  switch (e.type) {
    case "VaultCreated":
      await c.query(
        `INSERT INTO vaults (chain, address, owner_address, created_at, created_block) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (chain, address) DO NOTHING`,
        [chain, e.vault, e.owner, at, e.blockNumber.toString()],
      );
      return;
    case "PoolSet": {
      const i = e.info;
      const protocol = enumAt(PROTOCOL, i.protocol, "protocol");
      const poolKey =
        protocol === "v4"
          ? JSON.stringify({ currency0: i.token0, currency1: i.token1, fee: i.fee, tickSpacing: i.tickSpacing, hooks: i.hooks })
          : null;
      await c.query(
        `INSERT INTO allowed_pools (chain, pool_id, protocol, pool_address, pool_key, hooks, token0, token1, fee_tier, tick_spacing, enabled, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (chain, pool_id) DO UPDATE SET protocol = EXCLUDED.protocol, pool_address = EXCLUDED.pool_address,
           pool_key = EXCLUDED.pool_key, hooks = EXCLUDED.hooks, token0 = EXCLUDED.token0, token1 = EXCLUDED.token1,
           fee_tier = EXCLUDED.fee_tier, tick_spacing = EXCLUDED.tick_spacing, enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
        [chain, e.poolId, protocol, protocol === "v3" ? i.pool : null, poolKey, protocol === "v4" ? i.hooks : null,
          i.token0, i.token1, i.fee, i.tickSpacing, i.enabled, at],
      );
      return;
    }
    case "VaultCategorySet": {
      const r = await c.query(`UPDATE vaults SET category = $3 WHERE chain = $1 AND address = $2`, [
        chain, e.vault, enumAt(CATEGORY, e.category, "category"),
      ]);
      if (r.rowCount === 0) warnings.push(`VaultCategorySet for unknown vault ${e.vault} (tx ${e.txHash})`);
      return;
    }
    case "FeesDistributed": {
      const id = await vaultId(c, chain, e.vault);
      if (!id) {
        warnings.push(`FeesDistributed for unknown vault ${e.vault} (tx ${e.txHash})`);
        return;
      }
      const recipients = e.recipients.map((address, i) => ({ address, amount: (e.others[i] ?? 0n).toString() }));
      await c.query(
        `INSERT INTO fee_distributions (date, vault_id, category, token, total_amount, total_usd, user_amount, recipients, tx_hash, log_index)
         SELECT ($2::timestamptz AT TIME ZONE 'UTC')::date, v.id, v.category, $3, $4, NULL, $5, $6, $7, $8 FROM vaults v WHERE v.id = $1
         ON CONFLICT (tx_hash, log_index) DO NOTHING`,
        [id, at, e.token, e.totalAmount.toString(), e.userShare.toString(), JSON.stringify(recipients), e.txHash, e.logIndex],
      );
      await insertVaultEvent(c, id, e, e.token, e.totalAmount);
      return;
    }
    default:
      break;
  }

  // ここから先は Vault が出すイベント
  const id = await vaultId(c, chain, e.emitter);
  if (!id) throw new Error(`event ${e.type} from unknown vault ${e.emitter} (tx ${e.txHash})`);

  switch (e.type) {
    case "Deposited":
    case "Withdrawn":
    case "FeeDistributionFailed":
      await insertVaultEvent(c, id, e, e.token, e.amount);
      return;
    case "Swapped":
      await insertVaultEvent(c, id, e, e.tokenIn, e.amountIn);
      return;
    case "ModeSet": {
      const mode = enumAt(MODE, e.mode, "mode");
      await c.query(`UPDATE vaults SET mode = $2 WHERE id = $1`, [id, mode]);
      await c.query(`UPDATE vault_plans SET ended_at = $2 WHERE vault_id = $1 AND ended_at IS NULL`, [id, at]);
      if (mode !== "custom") {
        // チェーン上の planId は DB の plans.id と同じ番号で発行する前提（Registry.setPlanVersion の運用）
        const pv = await c.query<{ id: string; allocation_hash: string }>(
          `SELECT id, allocation_hash FROM plan_versions WHERE plan_id = $1 AND version = $2`,
          [e.planId.toString(), e.planVersion.toString()],
        );
        const row = pv.rows[0];
        if (!row) {
          warnings.push(`ModeSet: plan ${e.planId} v${e.planVersion} is not in plan_versions (vault ${e.emitter})`);
        } else {
          if (row.allocation_hash.toLowerCase() !== e.allocationHash.toLowerCase()) {
            warnings.push(`ModeSet: allocation hash differs from plan_versions ${row.id} (vault ${e.emitter})`);
          }
          await c.query(
            `INSERT INTO vault_plans (vault_id, plan_version_id, started_at) VALUES ($1, $2, $3)
             ON CONFLICT (vault_id, started_at) DO UPDATE SET plan_version_id = EXCLUDED.plan_version_id, ended_at = NULL`,
            [id, row.id, at],
          );
        }
      }
      await insertVaultEvent(c, id, e);
      return;
    }
    case "SettingsUpdated": {
      const s = e.settings;
      await c.query(
        `INSERT INTO vault_settings (vault_id, compound, rebalance_mode, ai_range, ai_swap, range_width_bps, rebalance_delay_sec, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (vault_id) DO UPDATE SET compound = EXCLUDED.compound, rebalance_mode = EXCLUDED.rebalance_mode,
           ai_range = EXCLUDED.ai_range, ai_swap = EXCLUDED.ai_swap, range_width_bps = EXCLUDED.range_width_bps,
           rebalance_delay_sec = EXCLUDED.rebalance_delay_sec, updated_at = EXCLUDED.updated_at`,
        [id, s.compound, s.rebalanceMode, s.aiRange, s.aiSwap, s.rangeWidthBps, s.rebalanceDelay, at],
      );
      await insertVaultEvent(c, id, e);
      return;
    }
    case "Paused":
    case "Unpaused": {
      // 設定がまだ無い Vault（SettingsUpdated 前）は vault_settings の行が無いので更新しない
      await c.query(`UPDATE vault_settings SET paused = $2, updated_at = $3 WHERE vault_id = $1`, [id, e.type === "Paused", at]);
      await insertVaultEvent(c, id, e);
      return;
    }
    case "PositionOpened": {
      const p = await c.query<{ protocol: string }>(`SELECT protocol FROM allowed_pools WHERE chain = $1 AND pool_id = $2`, [chain, e.poolId]);
      // Vault は許可プールにしかポジションを作れないので、Registry を同じ範囲から取り込んでいれば必ずある
      if (!p.rows[0]) throw new Error(`PositionOpened: pool ${e.poolId} not in allowed_pools (index the Registry from its deploy block)`);
      await c.query(
        `INSERT INTO positions (vault_id, position_index, pool_id, protocol, token_id, tick_lower, tick_upper, opened_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (vault_id, position_index) DO NOTHING`,
        [id, e.positionId.toString(), e.poolId, p.rows[0].protocol, e.tokenId.toString(), e.tickLower, e.tickUpper, at],
      );
      await insertVaultEvent(c, id, e);
      return;
    }
    case "PositionClosed":
      await c.query(
        `UPDATE positions SET active = false, closed_at = $3, liquidity = 0, out_of_range_since = NULL
         WHERE vault_id = $1 AND position_index = $2`,
        [id, e.positionId.toString(), at],
      );
      await insertVaultEvent(c, id, e);
      return;
    default:
      await insertVaultEvent(c, id, e);
      return;
  }
}

async function insertVaultEvent(c: pg.PoolClient, vaultIdValue: string, e: IndexedEvent, token?: Address, amount?: bigint) {
  const kind = KIND[e.type];
  if (!kind) throw new Error(`no vault_events kind for ${e.type}`);
  const data: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) if (!META_KEYS.has(k)) data[k] = v;
  await c.query(
    `INSERT INTO vault_events (vault_id, kind, token, amount, data, tx_hash, log_index, block_number, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (tx_hash, log_index) DO NOTHING`,
    [vaultIdValue, kind, token ?? null, amount === undefined ? null : amount.toString(), JSON.stringify(data, bigintReplacer),
      e.txHash, e.logIndex, e.blockNumber.toString(), new Date(e.timestamp)],
  );
}
