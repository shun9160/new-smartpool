import { describe, expect, it } from "vitest";
import { Executor } from "../src/executor.js";
import { MemoryStore } from "../src/store/store.js";
import { FakeGateway, FakeNotifier, VAULT } from "./fakes.js";

function setup() {
  const gw = new FakeGateway();
  const store = new MemoryStore();
  const notifier = new FakeNotifier();
  const sleeps: number[] = [];
  const ex = new Executor(gw, store, notifier, {
    maxAttempts: 3, retryDelayMs: 60_000, failureLimit: 3, gasPriceCapWei: 10n ** 9n,
    sleep: async (ms) => void sleeps.push(ms),
  });
  return { gw, store, notifier, ex, sleeps };
}

describe("Executor", () => {
  it("sends after successful simulation and records success", async () => {
    const { gw, store, ex } = setup();
    expect(await ex.execute({ job: "collect", vault: VAULT, fn: "collect", args: [0n] })).toBe("success");
    expect(gw.sent).toHaveLength(1);
    expect(store.jobs[0]).toMatchObject({ result: "success", txHash: "0x01" });
  });

  it("does not send when simulation reverts, and does not retry", async () => {
    const { gw, store, ex, sleeps } = setup();
    gw.simResults = [{ ok: false, kind: "revert", reason: "PriceDeviationTooHigh" }];
    expect(await ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] })).toBe("simulated_revert");
    expect(gw.sent).toHaveLength(0);
    expect(sleeps).toHaveLength(0);
    expect(store.jobs[0]!.reason).toBe("PriceDeviationTooHigh");
    expect(await store.getFailureCount("base", VAULT)).toBe(0);
  });

  it("retries after 1 minute and disables the vault after 3 consecutive failures", async () => {
    const { gw, store, ex, notifier, sleeps } = setup();
    gw.sendResults = [false, new Error("nonce too low"), false];
    expect(await ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] })).toBe("failed");
    expect(sleeps).toEqual([60_000, 60_000]);
    expect(await store.isVaultDisabled("base", VAULT)).toBe(true);
    expect(notifier.messages.some((m) => m.level === "error")).toBe(true);
    // 停止後は送らない
    expect(await ex.execute({ job: "collect", vault: VAULT, fn: "collect", args: [0n] })).toBe("skipped");
  });

  it("success resets the failure counter", async () => {
    const { gw, store, ex } = setup();
    gw.sendResults = [false, true];
    expect(await ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] })).toBe("success");
    expect(await store.getFailureCount("base", VAULT)).toBe(0);
  });

  it("retries RPC errors during simulation", async () => {
    const { gw, ex } = setup();
    gw.simResults = [{ ok: false, kind: "rpc", reason: "timeout" }];
    expect(await ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] })).toBe("success");
    expect(gw.calls).toHaveLength(2);
  });

  it("defers collect/compound when gas is expensive or balance is low, but not rebalance", async () => {
    const { gw, ex } = setup();
    gw.gas = 2n * 10n ** 9n;
    expect(await ex.execute({ job: "collect", vault: VAULT, fn: "collect", args: [0n] })).toBe("skipped");
    expect(await ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] })).toBe("success");
    gw.gas = 1n;
    ex.lowGasBalance = true;
    expect(await ex.execute({ job: "compound", vault: VAULT, fn: "compound", args: [0n] })).toBe("skipped");
    expect(await ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] })).toBe("success");
  });

  it("allows only one operation per vault at a time", async () => {
    const { gw, ex } = setup();
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const orig = gw.waitForReceipt.bind(gw);
    gw.waitForReceipt = async (h) => {
      await blocked;
      return orig(h);
    };
    const first = ex.execute({ job: "rebalance", vault: VAULT, fn: "rebalance", args: [] });
    await new Promise((r) => setTimeout(r, 0));
    expect(await ex.execute({ job: "collect", vault: VAULT, fn: "collect", args: [0n] })).toBe("skipped");
    release();
    expect(await first).toBe("success");
  });
});
