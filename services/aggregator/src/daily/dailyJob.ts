import type { Address } from "viem";
import { utcDate } from "@smartpool/shared";
import type { StatsGateway } from "../chain/statsGateway.js";
import { computeVaultDay, type PositionDay, type TokenPrice } from "./compute.js";
import { dayWindow, type PgStatsStore, type SnapshotRow } from "./pgStatsStore.js";

export interface DailyJobOptions {
  /** 日が変わってからこの時間を過ぎても集計できなかった Vault は status = 'failed' にする */
  cutoffMs: number;
}

export interface DailyRunResult {
  date: string;
  finalized: number;
  failed: { vault: Address; error: string }[];
  /** 締め切りを過ぎても集計できておらず failed として記録した Vault の数 */
  markedFailed: number;
}

/**
 * 日次集計（仕様書 7章, 毎日 00:00 UTC）。
 * 日末の状態はチェーンの「今」を読むので、日が変わった直後に実行する。失敗した Vault は締め切りまで次の周期でやり直す。
 * 日を戻しての再計算はできない（過去時点のポジション量・未回収手数料は読めないため）。
 */
export class DailyStatsJob {
  constructor(
    private readonly gw: StatsGateway,
    private readonly store: PgStatsStore,
    private readonly opts: DailyJobOptions,
  ) {}

  async run(now: Date): Promise<DailyRunResult> {
    const w = dayWindow(utcDate(new Date(now.getTime() - 86_400_000)));
    const prevDate = utcDate(new Date(w.start.getTime() - 86_400_000));
    const chain = this.gw.chain;
    const vaults = await this.store.listVaults(chain, w.end);
    const statuses = await this.store.dayStatuses(chain, w.date);
    const pastCutoff = now.getTime() - w.end.getTime() >= this.opts.cutoffMs;
    const prices = new Map<string, TokenPrice & { source: string }>();
    const priceOf = async (token: Address) => {
      const key = token.toLowerCase();
      let p = prices.get(key);
      if (!p) {
        p = await this.gw.tokenPrice(token);
        prices.set(key, p);
      }
      return p;
    };
    const othersCache = new Map<number, number>();

    const result: DailyRunResult = { date: w.date, finalized: 0, failed: [], markedFailed: 0 };
    for (const v of vaults) {
      if (statuses.has(v.id)) continue;
      if (pastCutoff) {
        // 締め切り後はチェーンの「今」が日末の状態とずれるので計算しない。failed として残す（累計は前回の値を引き継ぐ）
        const cumulative = await this.store.previousCumulative(v.id, w.date);
        await this.store.saveDay(
          v.id,
          w.date,
          { positionValueUsd: 0n, fees24hUsd: 0n, fees24hUserUsd: 0n, cumulativeEarningsUsd: cumulative, netDepositUsd: 0n, inRangeRatio: 0 },
          [],
          "failed",
        );
        result.markedFailed++;
        continue;
      }
      try {
        const rows = await this.store.positionsForDay(chain, v.id, w);
        const chainState = new Map((await this.gw.readPositions(v.address)).map((p) => [p.positionIndex, p]));
        const prev = await this.store.snapshots(v.id, prevDate);
        const collected = await this.store.collected(v.id, w);

        const positions: PositionDay[] = [];
        const snapshots: SnapshotRow[] = [];
        for (const row of rows) {
          const s = chainState.get(row.positionIndex);
          const c = collected.get(row.positionIndex);
          const start = prev.get(row.positionIndex);
          positions.push({
            positionIndex: row.positionIndex,
            token0: row.token0,
            token1: row.token1,
            activeAtEnd: s !== undefined,
            amount0: s?.amount0 ?? 0n,
            amount1: s?.amount1 ?? 0n,
            unclaimed0: s?.unclaimed0 ?? 0n,
            unclaimed1: s?.unclaimed1 ?? 0n,
            inRange: s?.inRange ?? false,
            unclaimedStart: start ? { unclaimed0: start.unclaimed0, unclaimed1: start.unclaimed1 } : null,
            collected0: c?.amount0 ?? 0n,
            collected1: c?.amount1 ?? 0n,
          });
          if (s) snapshots.push(s);
          await priceOf(row.token0);
          await priceOf(row.token1);
        }
        for (const t of await this.store.tokensMissingUsd(v.id, w.end)) await priceOf(t);

        let othersBps = othersCache.get(v.category);
        if (othersBps === undefined) {
          othersBps = await this.gw.othersBps(v.category);
          othersCache.set(v.category, othersBps);
        }

        const netDepositUsd = await this.store.fillUsdAndNetDeposit(v.id, w.end, prices);
        const day = computeVaultDay({
          positions,
          prices,
          othersBps,
          previousCumulative: await this.store.previousCumulative(v.id, w.date),
          netDepositUsd,
          rangeSamples: await this.store.rangeSamples(v.id, w),
        });
        await this.store.saveDay(v.id, w.date, day, snapshots, "final");
        result.finalized++;
      } catch (e) {
        result.failed.push({ vault: v.address, error: e instanceof Error ? e.message : String(e) });
      }
    }

    if (prices.size > 0) await this.store.recordPrices(chain, w.end, prices);
    return result;
  }
}

/** 1 時間ごとのレンジ内サンプル */
export class RangeSampler {
  constructor(
    private readonly gw: StatsGateway,
    private readonly store: PgStatsStore,
  ) {}

  async run(now: Date): Promise<{ sampled: number; failed: number }> {
    let sampled = 0;
    let failed = 0;
    for (const v of await this.store.listVaults(this.gw.chain, now)) {
      try {
        const s = await this.gw.rangeStatus(v.address);
        await this.store.insertRangeSamples(v.id, now, s);
        sampled += s.length;
      } catch {
        failed++;
      }
    }
    return { sampled, failed };
  }
}
