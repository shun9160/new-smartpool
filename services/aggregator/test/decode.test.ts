import { describe, expect, it } from "vitest";
import { getAddress } from "viem";
import { decodeLog, sortEvents } from "../src/indexer/decode.js";
import { abis, DISTRIBUTOR, FACTORY, makeLog, OWNER, POOL, POOL_ID, REGISTRY, TOKEN0, TOKEN1, VAULT_A } from "./logs.js";

describe("decodeLog", () => {
  it("decodes VaultCreated with lower-cased addresses", () => {
    const log = makeLog(abis.factory, "VaultCreated", { owner: OWNER, vault: getAddress(VAULT_A) }, FACTORY, 10n, 3);
    const e = decodeLog(log, "factory");
    expect(e).toMatchObject({ type: "VaultCreated", owner: OWNER, vault: VAULT_A, blockNumber: 10n, logIndex: 3, emitter: FACTORY });
  });

  it("decodes PoolSet tuple", () => {
    const info = { protocol: 0, token0: TOKEN0, token1: TOKEN1, fee: 500, tickSpacing: 10, hooks: "0x0000000000000000000000000000000000000000", pool: POOL, enabled: true };
    const e = decodeLog(makeLog(abis.registry, "PoolSet", { poolId: POOL_ID, info }, REGISTRY, 1n), "registry");
    expect(e).toMatchObject({ type: "PoolSet", poolId: POOL_ID, info: { protocol: 0, fee: 500, tickSpacing: 10, pool: POOL, enabled: true } });
  });

  it("decodes vault events", () => {
    const settings = { compound: true, rebalanceMode: 1, aiRange: false, aiSwap: true, rangeWidthBps: 600, rebalanceDelay: 3600 };
    expect(decodeLog(makeLog(abis.vault, "SettingsUpdated", { settings }, VAULT_A, 1n), "vault")).toMatchObject({ type: "SettingsUpdated", settings });
    expect(decodeLog(makeLog(abis.vault, "Deposited", { token: TOKEN0, amount: 5n }, VAULT_A, 1n), "vault")).toMatchObject({
      type: "Deposited", token: TOKEN0, amount: 5n,
    });
    expect(
      decodeLog(
        makeLog(abis.vault, "PositionOpened", { positionId: 0n, poolId: POOL_ID, tokenId: 77n, tickLower: -120, tickUpper: 60, amount0: 1n, amount1: 2n }, VAULT_A, 1n),
        "vault",
      ),
    ).toMatchObject({ type: "PositionOpened", positionId: 0n, tokenId: 77n, tickLower: -120, tickUpper: 60 });
    expect(decodeLog(makeLog(abis.vault, "FeesCollected", { vault: VAULT_A, positionId: 2n, amount0: 3n, amount1: 4n }, VAULT_A, 1n), "vault")).toMatchObject({
      type: "FeesCollected", positionId: 2n, amount0: 3n, amount1: 4n,
    });
  });

  it("decodes FeesDistributed arrays", () => {
    const log = makeLog(
      abis.distributor,
      "FeesDistributed",
      { vault: VAULT_A, token: TOKEN0, totalAmount: 100n, userShare: 70n, recipients: [OWNER], others: [30n] },
      DISTRIBUTOR,
      1n,
    );
    expect(decodeLog(log, "feeDistributor")).toMatchObject({ type: "FeesDistributed", vault: VAULT_A, totalAmount: 100n, userShare: 70n, recipients: [OWNER], others: [30n] });
  });

  it("ignores events that are not indexed and logs from the wrong contract kind", () => {
    expect(decodeLog(makeLog(abis.registry, "KeeperSet", { keeper: OWNER, allowed: true }, REGISTRY, 1n), "registry")).toBeNull();
    // Vault のログを Factory として読もうとしても null
    expect(decodeLog(makeLog(abis.vault, "Deposited", { token: TOKEN0, amount: 5n }, VAULT_A, 1n), "factory")).toBeNull();
  });

  it("sorts by block then log index", () => {
    const xs = [
      { blockNumber: 2n, logIndex: 0 },
      { blockNumber: 1n, logIndex: 5 },
      { blockNumber: 1n, logIndex: 1 },
    ];
    expect(sortEvents(xs)).toEqual([xs[2], xs[1], xs[0]]);
  });
});
