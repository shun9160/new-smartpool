import pg from "pg";
import { loadConfig } from "./config.js";
import { ConsoleNotifier, TelegramNotifier, type Notifier } from "./notifier.js";
import { ViemGateway } from "./chain/viemGateway.js";
import { devAccount } from "./chain/signer.js";
import { PgPlanSource, StaticPlanSource } from "./chain/planSource.js";
import { MemoryStore, type KeeperStore } from "./store/store.js";
import { PgStore } from "./store/pgStore.js";
import { Executor } from "./executor.js";
import { KeeperJobs } from "./jobs/runner.js";
import { Scheduler, type ScheduledJob } from "./scheduler.js";
import type { PlanSource } from "./chain/gateway.js";

async function main() {
  const cfg = loadConfig();
  const notifier: Notifier = cfg.telegram ? new TelegramNotifier(cfg.telegram.botToken, cfg.telegram.chatId) : new ConsoleNotifier();

  let store: KeeperStore;
  let plans: PlanSource;
  if (cfg.databaseUrl) {
    const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
    store = new PgStore(pool);
    plans = new PgPlanSource(pool);
  } else {
    if (process.env.NODE_ENV === "production") throw new Error("DATABASE_URL is required in production");
    store = new MemoryStore();
    plans = new StaticPlanSource(new Map());
  }

  // TODO: 本番は KMS の RemoteSigner を accountFromRemoteSigner で包んで使う（KMS ベンダー要確認）
  const account = devAccount();

  const jobs: ScheduledJob[] = [];
  for (const chainCfg of cfg.chains) {
    const gw = new ViemGateway(chainCfg, account);
    const executor = new Executor(gw, store, notifier, {
      maxAttempts: cfg.retry.maxAttempts,
      retryDelayMs: cfg.retry.delayMs,
      failureLimit: cfg.failureLimit,
      gasPriceCapWei: cfg.gasPriceCapWei,
    });
    const k = new KeeperJobs(gw, executor, store, plans, notifier, cfg);
    const c = chainCfg.chain;
    jobs.push(
      { name: `${c}:health`, intervalMs: cfg.intervals.healthMs, run: () => k.runHealth(), runOnStart: true },
      { name: `${c}:allocate`, intervalMs: cfg.intervals.allocateMs, run: () => k.runAllocate() },
      { name: `${c}:rebalance`, intervalMs: cfg.intervals.rebalanceMs, run: () => k.runRebalance() },
      { name: `${c}:collect`, intervalMs: cfg.intervals.dailyMs, run: () => k.runCollect() },
      { name: `${c}:drift`, intervalMs: cfg.intervals.dailyMs, run: () => k.runDrift() },
    );
  }

  const scheduler = new Scheduler(notifier);
  scheduler.start(jobs);
  await notifier.notify("info", `keeper started (${cfg.chains.map((c) => c.chain).join(", ")}) as ${account.address}`);

  const shutdown = () => {
    scheduler.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
