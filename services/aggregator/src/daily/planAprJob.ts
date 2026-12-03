import type pg from "pg";
import {
  aprBand,
  concentrationMultiplier,
  estimatedPositionApr,
  expectedPairApr,
  parseUsd,
  planRealizedApr,
  realizedApr,
  utcDate,
  weightedApr,
  type AllocationLeg,
  type Chain,
  type MicroUsd,
} from "@smartpool/shared";
import { dayWindow } from "./pgStatsStore.js";

/** 想定APRに使うプールの数値（過去30日） */
export interface PoolStats {
  fees30dUsd: MicroUsd;
  liquidityUsd: MicroUsd;
  /** そのレンジ幅で置いたときのレンジ内率（0〜1） */
  inRangeRatio: number;
}

/** プールの手数料・流動性の取得元（サブグラフ等。取得元は要確認） */
export interface PoolStatsSource {
  getPoolStats(chain: Chain, poolId: string, leg: AllocationLeg, date: string): Promise<PoolStats | null>;
}

/** 取得元が決まるまでの既定。想定APRは空欄（実績APRだけ入れる） */
export class NoPoolStats implements PoolStatsSource {
  async getPoolStats() {
    return null;
  }
}

export interface PlanAprOptions {
  /** リバランス・スワップ費用（年率換算。要確認、既定 0） */
  rebalanceCostRatio: number;
}

export interface PlanAprRunResult {
  date: string;
  written: number;
  /** 想定APRを出せなかった版（プールの数値が無い） */
  missingExpected: string[];
}

const usdList = (xs: string[]) => xs.map((x) => parseUsd(x));

/**
 * プランのAPR（仕様書 7.4）。日次集計（DailyStatsJob）の後に同じ日付で実行する。
 * - 実績APR（7日・30日）: その版で運用中の Vault の実績年率をポジション価値で重みづけ
 * - 想定APR: ペアごとの想定APRの配分加重 → 直近30日の日次値から幅（aprBand）
 */
export class PlanAprJob {
  constructor(
    private readonly pool: pg.Pool,
    private readonly chain: Chain,
    private readonly stats: PoolStatsSource,
    private readonly opts: PlanAprOptions,
  ) {}

  async run(now: Date): Promise<PlanAprRunResult> {
    const w = dayWindow(utcDate(new Date(now.getTime() - 86_400_000)));
    const result: PlanAprRunResult = { date: w.date, written: 0, missingExpected: [] };
    const versions = await this.pool.query<{ id: string; allocation: AllocationLeg[] }>(
      `SELECT pv.id, pv.allocation FROM plan_versions pv JOIN plans p ON p.id = pv.plan_id
       WHERE p.chain = $1 AND pv.published_at IS NOT NULL AND pv.published_at < $2 ORDER BY pv.id`,
      [this.chain, w.end],
    );

    for (const v of versions.rows) {
      // 実績
      const vaults = await this.pool.query<{ vault_id: string }>(
        `SELECT vault_id FROM vault_plans WHERE plan_version_id = $1 AND started_at < $2 AND (ended_at IS NULL OR ended_at >= $2)`,
        [v.id, w.end],
      );
      const r7: { apr: number; positionValue: MicroUsd }[] = [];
      const r30: { apr: number; positionValue: MicroUsd }[] = [];
      for (const { vault_id } of vaults.rows) {
        const days = await this.pool.query<{ fees: string; value: string }>(
          `SELECT fees_24h_user_usd::text AS fees, position_value_usd::text AS value FROM daily_vault_stats
           WHERE vault_id = $1 AND status = 'final' AND date <= $2 AND date > ($2::date - 30) ORDER BY date`,
          [vault_id, w.date],
        );
        if (days.rows.length === 0) continue;
        const fees = usdList(days.rows.map((d) => d.fees));
        const values = usdList(days.rows.map((d) => d.value));
        const latest = values[values.length - 1]!;
        r7.push({ apr: estimatedPositionApr(fees, values).apr, positionValue: latest });
        r30.push({ apr: realizedApr(fees, values).apr, positionValue: latest });
      }
      const realized7 = r7.length ? planRealizedApr(r7) : null;
      const realized30 = r30.length ? planRealizedApr(r30) : null;

      // 想定
      let mid: number | null = null;
      const legs: { weightBps: number; apr: number }[] = [];
      for (const leg of v.allocation) {
        const s = await this.stats.getPoolStats(this.chain, leg.poolId, leg, w.date);
        if (!s) break;
        legs.push({
          weightBps: leg.weightBps,
          apr: expectedPairApr({
            poolFees30d: s.fees30dUsd,
            poolLiquidityUsd: s.liquidityUsd,
            concentrationMultiplier: concentrationMultiplier(leg.rangeWidthBps),
            inRangeRatio: s.inRangeRatio,
            rebalanceCostRatio: this.opts.rebalanceCostRatio,
          }),
        });
      }
      if (v.allocation.length > 0 && legs.length === v.allocation.length) mid = weightedApr(legs);
      else result.missingExpected.push(v.id);

      let low: number | null = null;
      let high: number | null = null;
      if (mid !== null) {
        const hist = await this.pool.query<{ mid: string }>(
          `SELECT expected_apr_mid::text AS mid FROM plan_apr
           WHERE plan_version_id = $1 AND expected_apr_mid IS NOT NULL AND date < $2 AND date > ($2::date - 30) ORDER BY date`,
          [v.id, w.date],
        );
        const band = aprBand([...hist.rows.map((h) => Number(h.mid)), mid]);
        low = band.low;
        high = band.high;
      }

      await this.pool.query(
        `INSERT INTO plan_apr (plan_version_id, date, expected_apr_low, expected_apr_high, expected_apr_mid, realized_apr_7d, realized_apr_30d)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (plan_version_id, date) DO UPDATE SET expected_apr_low = EXCLUDED.expected_apr_low,
           expected_apr_high = EXCLUDED.expected_apr_high, expected_apr_mid = EXCLUDED.expected_apr_mid,
           realized_apr_7d = EXCLUDED.realized_apr_7d, realized_apr_30d = EXCLUDED.realized_apr_30d`,
        [v.id, w.date, fix(low), fix(high), fix(mid), fix(realized7), fix(realized30)],
      );
      result.written++;
    }
    return result;
  }
}

/** NUMERIC(12,8) に入る形（小数 8 桁） */
function fix(x: number | null): string | null {
  return x === null || !Number.isFinite(x) ? null : x.toFixed(8);
}
