import { describe, expect, it } from "vitest";
import { runDaily } from "../src/runner.js";
import type { Indexer } from "../src/indexer/indexer.js";
import type { DailyStatsJob, DailyRunResult } from "../src/daily/dailyJob.js";
import type { PlanAprJob } from "../src/daily/planAprJob.js";

const notifier = { messages: [] as string[], async notify(_l: string, m: string) { this.messages.push(m); } };

function setup(through: number | null, daily: Partial<DailyRunResult>) {
  const calls = { daily: 0, plan: 0 };
  const args = {
    chain: "base",
    now: new Date("2026-12-02T00:10:00Z"),
    indexer: { indexedThrough: async () => through } as unknown as Indexer,
    daily: { run: async () => { calls.daily++; return { date: "2026-12-01", finalized: 0, failed: [], markedFailed: 0, ...daily }; } } as unknown as DailyStatsJob,
    planApr: { run: async () => { calls.plan++; return { date: "2026-12-01", written: 1, missingExpected: [] }; } } as unknown as PlanAprJob,
    notifier,
  };
  return { args, calls };
}

describe("runDaily", () => {
  it("waits until the indexer has passed midnight UTC", async () => {
    const { args, calls } = setup(Date.parse("2026-12-01T23:59:58Z"), {});
    expect(await runDaily(args)).toBe("waiting_for_indexer");
    expect(calls.daily).toBe(0);
    expect(await runDaily(setup(null, {}).args)).toBe("waiting_for_indexer");
  });

  it("recomputes plan APR only when vault stats changed", async () => {
    const a = setup(Date.parse("2026-12-02T00:00:02Z"), { finalized: 0 });
    expect(await runDaily(a.args)).toBe("done");
    expect(a.calls).toEqual({ daily: 1, plan: 0 });
    const b = setup(Date.parse("2026-12-02T00:00:02Z"), { finalized: 3 });
    await runDaily(b.args);
    expect(b.calls).toEqual({ daily: 1, plan: 1 });
  });
});
