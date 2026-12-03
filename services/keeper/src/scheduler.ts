import type { Notifier } from "./notifier.js";

export interface ScheduledJob {
  name: string;
  intervalMs: number;
  run: () => Promise<unknown>;
  /** 起動直後に1回実行するか */
  runOnStart?: boolean;
}

/**
 * 単純な周期実行。同じジョブは前回が終わるまで次を始めない。
 * 1 回の例外で全体を止めず、通知して次の周期で再試行する。
 */
export class Scheduler {
  private timers: NodeJS.Timeout[] = [];
  private running = new Set<string>();
  private stopped = false;

  constructor(private readonly notifier: Notifier) {}

  start(jobs: ScheduledJob[]) {
    for (const job of jobs) {
      const tick = () => void this.runOnce(job);
      if (job.runOnStart) tick();
      this.timers.push(setInterval(tick, job.intervalMs));
    }
  }

  async runOnce(job: ScheduledJob) {
    if (this.stopped || this.running.has(job.name)) return;
    this.running.add(job.name);
    try {
      await job.run();
    } catch (e) {
      await this.notifier.notify("error", `job ${job.name} failed: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
    } finally {
      this.running.delete(job.name);
    }
  }

  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
