import { describe, expect, it } from "vitest";
import pg from "pg";
import type { Address } from "viem";
import type { Chain } from "@smartpool/shared";
import { DailyStatsJob, RangeSampler } from "../src/daily/dailyJob.js";
import { NoPoolStats, PlanAprJob, type PoolStatsSource } from "../src/daily/planAprJob.js";
import { PgStatsStore } from "../src/daily/pgStatsStore.js";
import type { PositionChainState, StatsGateway } from "../src/chain/statsGateway.js";
import { OWNER, POOL, POOL_ID, TOKEN0, TOKEN1, VAULT_A } from "./logs.js";

const url = process.env.TEST_DATABASE_URL;
const VAULT_BAD = "0xbadbadbadbadbadbadbadbadbadbadbadbadbad0" as Address;
const E18 = 10n ** 18n;

class FakeStatsGateway implements StatsGateway {
  readonly chain: Chain = "base";
  positions = new Map<string, PositionChainState[]>();
  async readPositions(vault: Address) {
    const p = this.positions.get(vault);
    if (!p) throw new Error("rpc down");
    return p;
  }
  async rangeStatus(vault: Address) {
    return (await this.readPositions(vault)).map((p) => ({ positionIndex: p.positionIndex, inRange: p.inRange }));
  }
  async tokenPrice(token: Address) {
    return token === TOKEN0 ? { decimals: 18, priceMicroUsd: 2_000_000_000n, source: "test" } : { decimals: 6, priceMicroUsd: 1_000_000n, source: "test" };
  }
  async othersBps(category: number) {
    return category === 1 ? 3000 : 0;
  }
}

let tx = 0;
async function event(pool: pg.Pool, vaultId: string, kind: string, at: string, fields: { token?: string; amount?: bigint; data?: object }) {
  tx++;
  await pool.query(
    `INSERT INTO vault_events (vault_id, kind, token, amount, data, tx_hash, log_index, block_number, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8)`,
    [vaultId, kind, fields.token ?? null, fields.amount?.toString() ?? null, JSON.stringify(fields.data ?? {}), `0x${tx.toString(16).padStart(64, "0")}`, tx, at],
  );
}

describe.skipIf(!url)("DailyStatsJob / PlanAprJob (PostgreSQL)", () => {
  it("computes two days, carries cumulative, handles failures and plan APR", async () => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      await pool.query(`TRUNCATE indexer_cursors, vault_events, fee_distributions, positions, vault_settings, vault_plans, plan_apr,
        plan_versions, plans, allowed_pools, keeper_jobs, daily_vault_stats, daily_position_snapshots, range_samples, price_snapshots,
        vaults RESTART IDENTITY CASCADE`);
      await pool.query(
        `INSERT INTO allowed_pools (chain, pool_id, protocol, pool_address, token0, token1, fee_tier, tick_spacing, enabled)
         VALUES ('base', $1, 'v3', $2, $3, $4, 500, 10, true)`,
        [POOL_ID, POOL, TOKEN0, TOKEN1],
      );
      await pool.query(
        `INSERT INTO vaults (chain, address, owner_address, category, mode, created_at, created_block) VALUES
         ('base', $1, $3, 'vip', 'plan_diversified', '2026-11-30T10:00:00Z', 1),
         ('base', $2, $3, 'general', 'custom', '2026-11-30T10:00:00Z', 1)`,
        [VAULT_A, VAULT_BAD, OWNER],
      );
      await pool.query(
        `INSERT INTO positions (vault_id, position_index, pool_id, protocol, token_id, tick_lower, tick_upper, opened_at)
         VALUES (1, 0, $1, 'v3', 9, -60, 60, '2026-11-30T11:00:00Z'), (2, 0, $1, 'v3', 10, -60, 60, '2026-11-30T11:00:00Z')`,
        [POOL_ID],
      );
      await event(pool, "1", "deposit", "2026-12-01T01:00:00Z", { token: TOKEN0, amount: E18 });
      await event(pool, "1", "deposit", "2026-12-01T01:00:00Z", { token: TOKEN1, amount: 1_000_000_000n });

      const gw = new FakeStatsGateway();
      gw.positions.set(VAULT_A, [{ positionIndex: 0, amount0: E18, amount1: 1_000_000_000n, unclaimed0: E18 / 1000n, unclaimed1: 0n, inRange: true }]);
      const store = new PgStatsStore(pool);
      const job = new DailyStatsJob(gw, store, { cutoffMs: 2 * 3600_000 });

      // 12/01 分（12/02 00:10 に実行）
      const r1 = await job.run(new Date("2026-12-02T00:10:00Z"));
      expect(r1).toMatchObject({ date: "2026-12-01", finalized: 1, markedFailed: 0 });
      expect(r1.failed.map((f) => f.vault)).toEqual([VAULT_BAD]);

      const day1 = await pool.query(`SELECT * FROM daily_vault_stats WHERE vault_id = 1 AND date = '2026-12-01'`);
      expect(day1.rows[0]).toMatchObject({
        position_value_usd: "3000.000000", fees_24h_usd: "2.000000", fees_24h_user_usd: "1.400000",
        cumulative_earnings_usd: "1.400000", net_deposit_usd: "3000.000000", in_range_ratio: "1.000000", status: "final",
      });
      const usd = await pool.query(`SELECT amount_usd FROM vault_events WHERE kind = 'deposit' ORDER BY id`);
      expect(usd.rows.map((r) => r.amount_usd)).toEqual(["2000.000000", "1000.000000"]);
      expect((await pool.query(`SELECT count(*)::int AS n FROM price_snapshots`)).rows[0].n).toBe(2);

      // 再実行しても確定済みは計算し直さない。締め切り後は失敗分を failed として残す
      gw.positions.set(VAULT_A, []);
      const r1b = await job.run(new Date("2026-12-02T03:00:00Z"));
      expect(r1b).toMatchObject({ finalized: 0, markedFailed: 1, failed: [] });
      const bad = await pool.query(`SELECT status, cumulative_earnings_usd FROM daily_vault_stats WHERE vault_id = 2`);
      expect(bad.rows).toEqual([{ status: "failed", cumulative_earnings_usd: "0.000000" }]);

      // 12/02: 0.001 ETH 回収、未回収は 0.002 ETH、500 USDC 出金。1 時間ごとのサンプルは 3/4 がレンジ内
      gw.positions.set(VAULT_A, [{ positionIndex: 0, amount0: E18, amount1: 500_000_000n, unclaimed0: (2n * E18) / 1000n, unclaimed1: 0n, inRange: true }]);
      await event(pool, "1", "fees_collected", "2026-12-02T05:00:00Z", { data: { positionId: "0", amount0: (E18 / 1000n).toString(), amount1: "0" } });
      await event(pool, "1", "withdraw", "2026-12-02T06:00:00Z", { token: TOKEN1, amount: 500_000_000n });
      const sampler = new RangeSampler(gw, store);
      for (const h of [1, 2, 3]) await sampler.run(new Date(`2026-12-02T0${h}:00:00Z`));
      await store.insertRangeSamples("1", new Date("2026-12-02T04:00:00Z"), [{ positionIndex: 0, inRange: false }]);

      const r2 = await job.run(new Date("2026-12-03T00:05:00Z"));
      expect(r2.finalized).toBe(1);
      const day2 = await pool.query(`SELECT * FROM daily_vault_stats WHERE vault_id = 1 AND date = '2026-12-02'`);
      expect(day2.rows[0]).toMatchObject({
        position_value_usd: "2500.000000", fees_24h_usd: "4.000000", fees_24h_user_usd: "2.800000",
        cumulative_earnings_usd: "4.200000", net_deposit_usd: "2500.000000", in_range_ratio: "0.750000",
      });

      // プランAPR: VAULT_A をプラン版で運用中にする
      const plan = await pool.query<{ id: string }>(
        `INSERT INTO plans (name, risk_level, chain, mode, status) VALUES ('p', 2, 'base', 'plan_diversified', 'published') RETURNING id`,
      );
      const pv = await pool.query<{ id: string }>(
        `INSERT INTO plan_versions (plan_id, version, allocation, allocation_hash, published_at)
         VALUES ($1, 1, $2, '0x00', '2026-11-01T00:00:00Z') RETURNING id`,
        [plan.rows[0]!.id, JSON.stringify([{ poolId: POOL_ID, weightBps: 10000, rangeWidthBps: 600 }])],
      );
      await pool.query(`INSERT INTO vault_plans (vault_id, plan_version_id, started_at) VALUES (1, $1, '2026-11-30T12:00:00Z')`, [pv.rows[0]!.id]);

      const none = await new PlanAprJob(pool, "base", new NoPoolStats(), { rebalanceCostRatio: 0 }).run(new Date("2026-12-03T00:30:00Z"));
      expect(none).toMatchObject({ date: "2026-12-02", written: 1, missingExpected: [pv.rows[0]!.id] });
      let apr = await pool.query(`SELECT * FROM plan_apr`);
      // 実績30日 = (1.4 + 2.8) ÷ 平均(3000, 2500) × 365 ÷ 2
      const expected30 = ((4.2 / 2750) * 365) / 2;
      expect(Number(apr.rows[0].realized_apr_30d)).toBeCloseTo(expected30, 6);
      expect(apr.rows[0].expected_apr_mid).toBeNull();

      const stats: PoolStatsSource = {
        async getPoolStats() {
          return { fees30dUsd: 30_000_000_000n, liquidityUsd: 10_000_000_000_000n, inRangeRatio: 0.8 };
        },
      };
      await new PlanAprJob(pool, "base", stats, { rebalanceCostRatio: 0.01 }).run(new Date("2026-12-03T00:30:00Z"));
      apr = await pool.query(`SELECT * FROM plan_apr`);
      const mid = Number(apr.rows[0].expected_apr_mid);
      expect(mid).toBeGreaterThan(0);
      // 履歴が 1 日分だけなので幅は 0
      expect(Number(apr.rows[0].expected_apr_low)).toBeCloseTo(mid, 8);
      expect(Number(apr.rows[0].expected_apr_high)).toBeCloseTo(mid, 8);
    } finally {
      await pool.end();
    }
  });
});
