import type { Indexer } from "./indexer/indexer.js";
import type { DailyStatsJob } from "./daily/dailyJob.js";
import type { PlanAprJob } from "./daily/planAprJob.js";
import type { Notifier } from "./notifier.js";

/**
 * 日次集計の 1 周期。取り込みが日末を過ぎていなければ待つ（その日のイベントが揃っていないため）。
 * Vault の集計に変化があったときだけプランAPRを計算し直す。
 */
export async function runDaily(args: {
  chain: string;
  now: Date;
  indexer: Indexer;
  daily: DailyStatsJob;
  planApr: PlanAprJob;
  notifier: Notifier;
}): Promise<"waiting_for_indexer" | "done"> {
  const { now, notifier } = args;
  const dayEnd = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const through = await args.indexer.indexedThrough();
  if (through === null || through < dayEnd) {
    return "waiting_for_indexer";
  }
  const r = await args.daily.run(now);
  for (const f of r.failed) await notifier.notify("warn", `${args.chain} daily ${r.date}: ${f.vault} failed: ${f.error}`);
  if (r.markedFailed > 0) await notifier.notify("error", `${args.chain} daily ${r.date}: ${r.markedFailed} vault(s) marked failed after cutoff`);
  if (r.finalized + r.markedFailed > 0) {
    const p = await args.planApr.run(now);
    if (p.missingExpected.length > 0) {
      await notifier.notify("info", `${args.chain} plan APR ${p.date}: expected APR unavailable for plan_versions ${p.missingExpected.join(",")}`);
    }
  }
  return "done";
}
