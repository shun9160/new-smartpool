import pg from "pg";
import { loadConfig } from "./config.js";
import { ConsoleNotifier } from "./notifier.js";
import { Scheduler, type ScheduledJob } from "./scheduler.js";
import { ViemLogSource } from "./chain/viemLogSource.js";
import { ViemStatsGateway } from "./chain/viemStatsGateway.js";
import { Indexer } from "./indexer/indexer.js";
import { PgIndexStore } from "./indexer/pgIndexStore.js";
import { DailyStatsJob, RangeSampler } from "./daily/dailyJob.js";
import { PgStatsStore } from "./daily/pgStatsStore.js";
import { NoPoolStats, PlanAprJob } from "./daily/planAprJob.js";
import { runDaily } from "./runner.js";

async function main() {
  const cfg = loadConfig();
  const notifier = new ConsoleNotifier();
  const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
  const indexStore = new PgIndexStore(pool);
  const statsStore = new PgStatsStore(pool);
  // TODO: プール手数料・流動性の取得元（サブグラフ等）が決まったら差し替える（要確認）
  const poolStats = new NoPoolStats();

  const jobs: ScheduledJob[] = [];
  for (const c of cfg.chains) {
    const indexer = new Indexer(new ViemLogSource(c.rpcUrls), indexStore, {
      chain: c.chain,
      factory: c.factory,
      registry: c.registry,
      feeDistributor: c.feeDistributor,
      startBlock: BigInt(c.startBlock),
      ...cfg.indexer,
    });
    const gw = new ViemStatsGateway(c);
    const daily = new DailyStatsJob(gw, statsStore, cfg.daily);
    const planApr = new PlanAprJob(pool, c.chain, poolStats, { rebalanceCostRatio: cfg.rebalanceCostRatio });
    const sampler = new RangeSampler(gw, statsStore);
    jobs.push(
      {
        name: `${c.chain}:index`,
        intervalMs: cfg.indexer.intervalMs,
        runOnStart: true,
        run: async () => {
          for (const r of await indexer.catchUp(20)) {
            for (const w of r.warnings) await notifier.notify("warn", `${c.chain} index ${r.fromBlock}-${r.toBlock}: ${w}`);
          }
        },
      },
      { name: `${c.chain}:daily`, intervalMs: cfg.daily.intervalMs, runOnStart: true, run: () => runDaily({ chain: c.chain, now: new Date(), indexer, daily, planApr, notifier }) },
      { name: `${c.chain}:range`, intervalMs: cfg.rangeSampleIntervalMs, runOnStart: true, run: () => sampler.run(new Date()) },
    );
  }

  const scheduler = new Scheduler(notifier);
  scheduler.start(jobs);
  await notifier.notify("info", `aggregator started (${cfg.chains.map((c) => c.chain).join(", ")})`);

  const shutdown = () => {
    scheduler.stop();
    void pool.end().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
