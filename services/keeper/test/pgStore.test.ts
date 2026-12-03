import { describe, expect, it } from "vitest";
import pg from "pg";
import { PgStore } from "../src/store/pgStore.js";
import { VAULT } from "./fakes.js";

// マイグレーション適用済みの DB を TEST_DATABASE_URL で渡したときだけ実行する
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("PgStore", () => {
  it("persists keeper state and job history", async () => {
    const pool = new pg.Pool({ connectionString: url });
    const s = new PgStore(pool);
    try {
      // 前回の実行や他のテストの行が残っていても同じ結果になるようにする
      await pool.query("TRUNCATE keeper_jobs, keeper_vault_state, keeper_position_state");
      expect(await s.getFailureCount("base", VAULT)).toBe(0);
      await s.setFailureCount("base", VAULT, 2);
      expect(await s.getFailureCount("base", VAULT)).toBe(2);
      expect(await s.isVaultDisabled("base", VAULT)).toBe(false);
      await s.disableVault("base", VAULT, "test");
      expect(await s.isVaultDisabled("base", VAULT)).toBe(true);

      expect(await s.getOutOfRangeSince("base", VAULT, 3n)).toBeNull();
      await s.setOutOfRangeSince("base", VAULT, 3n, 1_700_000_000_000);
      expect(await s.getOutOfRangeSince("base", VAULT, 3n)).toBe(1_700_000_000_000);
      await s.setOutOfRangeSince("base", VAULT, 3n, null);
      expect(await s.getOutOfRangeSince("base", VAULT, 3n)).toBeNull();

      await s.recordJob({ chain: "base", jobType: "collect", vault: VAULT, txHash: "0x01", result: "success", reason: null, details: { fee0: 5n } });
      const r = await pool.query("SELECT vault_address, details FROM keeper_jobs");
      expect(r.rows[0]).toEqual({ vault_address: VAULT.toLowerCase(), details: { fee0: "5" } });
    } finally {
      await pool.end();
    }
  });
});
