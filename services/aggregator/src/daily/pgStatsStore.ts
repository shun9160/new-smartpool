import pg from "pg";
import type { Address } from "viem";
import { formatMicroUsd, parseUsd, toMicroUsd, type Chain, type MicroUsd } from "@smartpool/shared";
import type { TokenPrice, VaultDayResult } from "./compute.js";

const CATEGORY_ID: Record<string, number> = { general: 0, vip: 1, connector: 2 };

export interface DayWindow {
  /** YYYY-MM-DD（UTC） */
  date: string;
  start: Date;
  end: Date;
}

export function dayWindow(date: string): DayWindow {
  const start = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(start.getTime())) throw new Error(`invalid date ${date}`);
  return { date, start, end: new Date(start.getTime() + 86_400_000) };
}

export interface VaultRow {
  id: string;
  address: Address;
  category: number;
}

export interface PositionRow {
  positionIndex: number;
  token0: Address;
  token1: Address;
}

export interface SnapshotRow {
  positionIndex: number;
  amount0: bigint;
  amount1: bigint;
  unclaimed0: bigint;
  unclaimed1: bigint;
  inRange: boolean;
}

/** PostgreSQL 実装（001 / 003 / 004 のマイグレーション） */
export class PgStatsStore {
  constructor(readonly pool: pg.Pool) {}

  /** その日の終わりまでに作られた Vault */
  async listVaults(chain: Chain, end: Date): Promise<VaultRow[]> {
    const r = await this.pool.query<{ id: string; address: Address; category: string }>(
      `SELECT id, address, category FROM vaults WHERE chain = $1 AND created_at < $2 ORDER BY id`,
      [chain, end],
    );
    return r.rows.map((x) => ({ id: x.id, address: x.address, category: CATEGORY_ID[x.category]! }));
  }

  /** その日の集計が既にある Vault と状態 */
  async dayStatuses(chain: Chain, date: string): Promise<Map<string, string>> {
    const r = await this.pool.query<{ vault_id: string; status: string }>(
      `SELECT s.vault_id, s.status FROM daily_vault_stats s JOIN vaults v ON v.id = s.vault_id
       WHERE v.chain = $1 AND s.date = $2`,
      [chain, date],
    );
    return new Map(r.rows.map((x) => [x.vault_id, x.status]));
  }

  /** その日に開いていた（日末に開いている or その日に閉じた）ポジションとトークン */
  async positionsForDay(chain: Chain, vaultId: string, w: DayWindow): Promise<PositionRow[]> {
    const r = await this.pool.query<{ position_index: number; token0: Address; token1: Address }>(
      `SELECT p.position_index, a.token0, a.token1 FROM positions p
       JOIN allowed_pools a ON a.chain = $1 AND a.pool_id = p.pool_id
       WHERE p.vault_id = $2 AND p.opened_at < $4 AND (p.closed_at IS NULL OR p.closed_at >= $3)
       ORDER BY p.position_index`,
      [chain, vaultId, w.start, w.end],
    );
    return r.rows.map((x) => ({ positionIndex: x.position_index, token0: x.token0, token1: x.token1 }));
  }

  async snapshots(vaultId: string, date: string): Promise<Map<number, SnapshotRow>> {
    const r = await this.pool.query(
      `SELECT position_index, amount0, amount1, unclaimed0, unclaimed1, in_range FROM daily_position_snapshots
       WHERE vault_id = $1 AND date = $2`,
      [vaultId, date],
    );
    return new Map(
      r.rows.map((x) => [
        x.position_index as number,
        {
          positionIndex: x.position_index,
          amount0: BigInt(x.amount0),
          amount1: BigInt(x.amount1),
          unclaimed0: BigInt(x.unclaimed0),
          unclaimed1: BigInt(x.unclaimed1),
          inRange: x.in_range,
        },
      ]),
    );
  }

  /** その日に回収した手数料（FeesCollected）をポジションごとに合計 */
  async collected(vaultId: string, w: DayWindow): Promise<Map<number, { amount0: bigint; amount1: bigint }>> {
    const r = await this.pool.query<{ position_index: string; a0: string; a1: string }>(
      `SELECT data->>'positionId' AS position_index,
              SUM((data->>'amount0')::numeric)::text AS a0, SUM((data->>'amount1')::numeric)::text AS a1
       FROM vault_events WHERE vault_id = $1 AND kind = 'fees_collected' AND occurred_at >= $2 AND occurred_at < $3
       GROUP BY 1`,
      [vaultId, w.start, w.end],
    );
    return new Map(r.rows.map((x) => [Number(x.position_index), { amount0: BigInt(x.a0), amount1: BigInt(x.a1) }]));
  }

  /** 日より前の最後の確定集計の累計収益 */
  async previousCumulative(vaultId: string, date: string): Promise<MicroUsd> {
    const r = await this.pool.query<{ v: string }>(
      `SELECT cumulative_earnings_usd::text AS v FROM daily_vault_stats
       WHERE vault_id = $1 AND date < $2 AND status = 'final' ORDER BY date DESC LIMIT 1`,
      [vaultId, date],
    );
    return r.rows[0] ? parseUsd(r.rows[0].v) : 0n;
  }

  async rangeSamples(vaultId: string, w: DayWindow): Promise<{ inRange: number; total: number }> {
    const r = await this.pool.query<{ in_range: number; total: number }>(
      `SELECT count(*) FILTER (WHERE in_range)::int AS in_range, count(*)::int AS total FROM range_samples
       WHERE vault_id = $1 AND sampled_at >= $2 AND sampled_at < $3`,
      [vaultId, w.start, w.end],
    );
    return { inRange: r.rows[0]!.in_range, total: r.rows[0]!.total };
  }

  /** USD 額がまだ入っていない入出金・手数料配分のトークン（日末まで） */
  async tokensMissingUsd(vaultId: string, end: Date): Promise<Address[]> {
    const r = await this.pool.query<{ token: Address }>(
      `SELECT DISTINCT token FROM vault_events WHERE vault_id = $1 AND kind IN ('deposit','withdraw') AND amount_usd IS NULL AND occurred_at < $2
       UNION
       SELECT DISTINCT f.token FROM fee_distributions f JOIN vault_events e ON e.tx_hash = f.tx_hash AND e.log_index = f.log_index
       WHERE f.vault_id = $1 AND f.total_usd IS NULL AND e.occurred_at < $2`,
      [vaultId, end],
    );
    return r.rows.map((x) => x.token);
  }

  async recordPrices(chain: Chain, at: Date, prices: Map<string, TokenPrice & { source: string }>) {
    for (const [token, p] of prices) {
      await this.pool.query(
        `INSERT INTO price_snapshots (chain, token, at, price_usd, source) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (chain, token, at) DO NOTHING`,
        [chain, token, at, formatMicroUsd(p.priceMicroUsd), p.source],
      );
    }
  }

  /**
   * 入出金と手数料配分に USD 額を入れる（日末の価格。前日までに入らなかった分も同じ価格で入れる）
   * その後、日末までの純入金額を返す。
   */
  async fillUsdAndNetDeposit(vaultId: string, end: Date, prices: Map<string, TokenPrice>): Promise<MicroUsd> {
    const ev = await this.pool.query<{ id: string; token: string; amount: string }>(
      `SELECT id, token, amount::text AS amount FROM vault_events
       WHERE vault_id = $1 AND kind IN ('deposit','withdraw') AND amount_usd IS NULL AND occurred_at < $2`,
      [vaultId, end],
    );
    for (const row of ev.rows) {
      const p = prices.get(row.token.toLowerCase());
      if (!p) throw new Error(`no price for ${row.token}`);
      await this.pool.query(`UPDATE vault_events SET amount_usd = $2 WHERE id = $1`, [
        row.id, formatMicroUsd(toMicroUsd(BigInt(row.amount), p.decimals, p.priceMicroUsd)),
      ]);
    }
    const fd = await this.pool.query<{ id: string; token: string; total_amount: string }>(
      `SELECT f.id, f.token, f.total_amount::text AS total_amount FROM fee_distributions f
       JOIN vault_events e ON e.tx_hash = f.tx_hash AND e.log_index = f.log_index
       WHERE f.vault_id = $1 AND f.total_usd IS NULL AND e.occurred_at < $2`,
      [vaultId, end],
    );
    for (const row of fd.rows) {
      const p = prices.get(row.token.toLowerCase());
      if (!p) throw new Error(`no price for ${row.token}`);
      await this.pool.query(`UPDATE fee_distributions SET total_usd = $2 WHERE id = $1`, [
        row.id, formatMicroUsd(toMicroUsd(BigInt(row.total_amount), p.decimals, p.priceMicroUsd)),
      ]);
    }
    const net = await this.pool.query<{ v: string }>(
      `SELECT COALESCE(SUM(CASE kind WHEN 'deposit' THEN amount_usd ELSE -amount_usd END), 0)::text AS v
       FROM vault_events WHERE vault_id = $1 AND kind IN ('deposit','withdraw') AND occurred_at < $2`,
      [vaultId, end],
    );
    return parseUsd(trimUsd(net.rows[0]!.v));
  }

  async saveDay(vaultId: string, date: string, r: VaultDayResult, snapshots: SnapshotRow[], status: "final" | "failed") {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO daily_vault_stats (vault_id, date, position_value_usd, fees_24h_usd, fees_24h_user_usd, cumulative_earnings_usd,
           net_deposit_usd, in_range_ratio, status, computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
         ON CONFLICT (vault_id, date) DO UPDATE SET position_value_usd = EXCLUDED.position_value_usd, fees_24h_usd = EXCLUDED.fees_24h_usd,
           fees_24h_user_usd = EXCLUDED.fees_24h_user_usd, cumulative_earnings_usd = EXCLUDED.cumulative_earnings_usd,
           net_deposit_usd = EXCLUDED.net_deposit_usd, in_range_ratio = EXCLUDED.in_range_ratio, status = EXCLUDED.status,
           computed_at = EXCLUDED.computed_at`,
        [vaultId, date, formatMicroUsd(r.positionValueUsd), formatMicroUsd(r.fees24hUsd), formatMicroUsd(r.fees24hUserUsd),
          formatMicroUsd(r.cumulativeEarningsUsd), formatMicroUsd(r.netDepositUsd), r.inRangeRatio.toFixed(6), status],
      );
      for (const s of snapshots) {
        await client.query(
          `INSERT INTO daily_position_snapshots (vault_id, position_index, date, amount0, amount1, unclaimed0, unclaimed1, in_range)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (vault_id, position_index, date) DO UPDATE SET amount0 = EXCLUDED.amount0, amount1 = EXCLUDED.amount1,
             unclaimed0 = EXCLUDED.unclaimed0, unclaimed1 = EXCLUDED.unclaimed1, in_range = EXCLUDED.in_range`,
          [vaultId, s.positionIndex, date, s.amount0.toString(), s.amount1.toString(), s.unclaimed0.toString(), s.unclaimed1.toString(), s.inRange],
        );
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }

  async insertRangeSamples(vaultId: string, at: Date, samples: { positionIndex: number; inRange: boolean }[]) {
    for (const s of samples) {
      await this.pool.query(
        `INSERT INTO range_samples (vault_id, position_index, sampled_at, in_range) VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING`,
        [vaultId, s.positionIndex, at, s.inRange],
      );
    }
  }
}

/** NUMERIC の文字列（小数 7 桁以上や末尾 0 なし）を parseUsd が読める形にする */
export function trimUsd(v: string): string {
  const [i, f = ""] = v.split(".");
  return f ? `${i}.${f.slice(0, 6)}` : i!;
}
