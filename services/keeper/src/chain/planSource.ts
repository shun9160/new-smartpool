import type pg from "pg";
import type { Hex } from "viem";
import type { AllocationLeg } from "@smartpool/shared";
import type { PlanSource } from "./gateway.js";

/** DB の plan_versions（公開済み）から配分を引く */
export class PgPlanSource implements PlanSource {
  constructor(private readonly pool: pg.Pool) {}

  async getLegsByHash(hash: Hex): Promise<AllocationLeg[] | null> {
    const res = await this.pool.query<{ allocation: AllocationLeg[] }>(
      `SELECT allocation FROM plan_versions WHERE lower(allocation_hash) = lower($1) AND published_at IS NOT NULL LIMIT 1`,
      [hash],
    );
    return res.rows[0]?.allocation ?? null;
  }
}

export class StaticPlanSource implements PlanSource {
  constructor(private readonly legsByHash: Map<string, AllocationLeg[]>) {}
  async getLegsByHash(hash: Hex) {
    return this.legsByHash.get(hash.toLowerCase()) ?? null;
  }
}
