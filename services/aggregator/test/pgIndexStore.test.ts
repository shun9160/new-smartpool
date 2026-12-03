import { describe, expect, it } from "vitest";
import pg from "pg";
import { PgIndexStore } from "../src/indexer/pgIndexStore.js";
import { Indexer } from "../src/indexer/indexer.js";
import { abis, DISTRIBUTOR, FACTORY, FakeLogSource, makeLog, OWNER, POOL, POOL_ID, REGISTRY, TOKEN0, TOKEN1, VAULT_A } from "./logs.js";

// マイグレーション適用済みの DB を TEST_DATABASE_URL で渡したときだけ実行する（テーブルを空にするので専用 DB を使う）
const url = process.env.TEST_DATABASE_URL;
const ZERO = "0x0000000000000000000000000000000000000000";

describe.skipIf(!url)("PgIndexStore", () => {
  it("writes vaults, settings, plans, positions, events and fee distributions", async () => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      await pool.query(`TRUNCATE indexer_cursors, vault_events, fee_distributions, positions, vault_settings, vault_plans,
        plan_apr, plan_versions, plans, allowed_pools, keeper_jobs, daily_vault_stats, vaults RESTART IDENTITY CASCADE`);
      const plan = await pool.query<{ id: string }>(
        `INSERT INTO plans (name, risk_level, chain, mode, status) VALUES ('p', 2, 'base', 'plan_diversified', 'published') RETURNING id`,
      );
      const hash = `0x${"ab".repeat(32)}`;
      await pool.query(
        `INSERT INTO plan_versions (plan_id, version, allocation, allocation_hash, published_at) VALUES ($1, 1, '[]', $2, now())`,
        [plan.rows[0]!.id, hash],
      );

      const settings = { compound: true, rebalanceMode: 0, aiRange: false, aiSwap: false, rangeWidthBps: 600, rebalanceDelay: 600 };
      const logs = [
        makeLog(abis.registry, "PoolSet", { poolId: POOL_ID, info: { protocol: 0, token0: TOKEN0, token1: TOKEN1, fee: 500, tickSpacing: 10, hooks: ZERO, pool: POOL, enabled: true } }, REGISTRY, 100n),
        makeLog(abis.factory, "VaultCreated", { owner: OWNER, vault: VAULT_A }, FACTORY, 101n),
        makeLog(abis.registry, "VaultCategorySet", { vault: VAULT_A, category: 1 }, REGISTRY, 101n, 1),
        makeLog(abis.vault, "SettingsUpdated", { settings }, VAULT_A, 102n),
        makeLog(abis.vault, "Deposited", { token: TOKEN0, amount: 1_000n }, VAULT_A, 103n),
        makeLog(abis.vault, "ModeSet", { mode: 1, planId: BigInt(plan.rows[0]!.id), planVersion: 1n, allocationHash: hash }, VAULT_A, 104n),
        makeLog(abis.vault, "PositionOpened", { positionId: 0n, poolId: POOL_ID, tokenId: 9n, tickLower: -60, tickUpper: 60, amount0: 500n, amount1: 0n }, VAULT_A, 105n),
        makeLog(abis.vault, "Paused", { account: OWNER }, VAULT_A, 106n),
        // 同じ取引の中: FeesCollected → FeesDistributed → PositionClosed
        makeLog(abis.vault, "FeesCollected", { vault: VAULT_A, positionId: 0n, amount0: 10n, amount1: 0n }, VAULT_A, 150n, 0),
        makeLog(abis.distributor, "FeesDistributed", { vault: VAULT_A, token: TOKEN0, totalAmount: 10n, userShare: 7n, recipients: [OWNER], others: [3n] }, DISTRIBUTOR, 150n, 1),
        makeLog(abis.vault, "PositionClosed", { positionId: 0n, amount0: 490n, amount1: 0n }, VAULT_A, 150n, 2),
        makeLog(abis.vault, "ModeSet", { mode: 0, planId: 0n, planVersion: 0n, allocationHash: `0x${"0".repeat(64)}` }, VAULT_A, 151n),
      ];
      const ix = new Indexer(new FakeLogSource(200n, logs), new PgIndexStore(pool), {
        chain: "base", factory: FACTORY, registry: REGISTRY, feeDistributor: DISTRIBUTOR,
        startBlock: 100n, chunkSize: 40n, confirmations: 0n, addressBatch: 100,
      });
      const results = await ix.catchUp();
      expect(results.flatMap((r) => r.warnings)).toEqual([]);

      const v = await pool.query(`SELECT id, owner_address, category, mode FROM vaults`);
      expect(v.rows).toEqual([{ id: "1", owner_address: OWNER, category: "vip", mode: "custom" }]);
      const s = await pool.query(`SELECT compound, range_width_bps, paused FROM vault_settings`);
      expect(s.rows).toEqual([{ compound: true, range_width_bps: 600, paused: true }]);
      const p = await pool.query(`SELECT position_index, protocol, token_id, active, closed_at IS NOT NULL AS closed FROM positions`);
      expect(p.rows).toEqual([{ position_index: 0, protocol: "v3", token_id: "9", active: false, closed: true }]);
      const vp = await pool.query(`SELECT ended_at IS NOT NULL AS ended FROM vault_plans`);
      expect(vp.rows).toEqual([{ ended: true }]);
      const fd = await pool.query(`SELECT category, total_amount, user_amount, total_usd, recipients, to_char(date, 'YYYY-MM-DD') AS date FROM fee_distributions`);
      expect(fd.rows).toEqual([
        { category: "vip", total_amount: "10", user_amount: "7", total_usd: null, recipients: [{ address: OWNER, amount: "3" }], date: "2026-12-01" },
      ]);
      const ev = await pool.query(`SELECT kind, token, amount FROM vault_events ORDER BY block_number, log_index`);
      expect(ev.rows.map((r) => r.kind)).toEqual([
        "settings_updated", "deposit", "mode_set", "position_opened", "paused", "fees_collected", "fees_distributed", "position_closed", "mode_set",
      ]);
      expect(ev.rows[1]).toEqual({ kind: "deposit", token: TOKEN0, amount: "1000" });
      const cur = await pool.query(`SELECT last_block FROM indexer_cursors WHERE chain = 'base'`);
      expect(cur.rows[0].last_block).toBe("200");
    } finally {
      await pool.end();
    }
  });

  it("rolls back the whole chunk on failure", async () => {
    const pool = new pg.Pool({ connectionString: url });
    try {
      await pool.query(`TRUNCATE indexer_cursors, vault_events, positions, allowed_pools, vaults RESTART IDENTITY CASCADE`);
      // 許可プールが登録されていないプールでのポジション作成 → 例外 → Vault 作成も取り消し
      const logs = [
        makeLog(abis.factory, "VaultCreated", { owner: OWNER, vault: VAULT_A }, FACTORY, 100n),
        makeLog(abis.vault, "PositionOpened", { positionId: 0n, poolId: POOL_ID, tokenId: 9n, tickLower: -60, tickUpper: 60, amount0: 1n, amount1: 0n }, VAULT_A, 101n),
      ];
      const ix = new Indexer(new FakeLogSource(200n, logs), new PgIndexStore(pool), {
        chain: "base", factory: FACTORY, registry: REGISTRY, feeDistributor: DISTRIBUTOR,
        startBlock: 100n, chunkSize: 200n, confirmations: 0n, addressBatch: 100,
      });
      await expect(ix.step()).rejects.toThrow(/not in allowed_pools/);
      expect((await pool.query(`SELECT count(*)::int AS n FROM vaults`)).rows[0].n).toBe(0);
      expect((await pool.query(`SELECT count(*)::int AS n FROM indexer_cursors`)).rows[0].n).toBe(0);
    } finally {
      await pool.end();
    }
  });
});
