/**
 * プラン配分のハッシュ（Vault.setMode の allocationHash と同じ計算）。
 * keccak256(abi.encode(AllocationLeg[]))、AllocationLeg = (bytes32 poolId, uint16 weightBps, uint16 rangeWidthBps)
 */
import { encodeAbiParameters, keccak256, pad, type Hex } from "viem";
import type { AllocationLeg, MicroUsd } from "./types.js";

export const BPS = 10_000;

const LEG_ARRAY_ABI = [
  {
    type: "tuple[]",
    components: [
      { name: "poolId", type: "bytes32" },
      { name: "weightBps", type: "uint16" },
      { name: "rangeWidthBps", type: "uint16" },
    ],
  },
] as const;

export function validateAllocation(legs: AllocationLeg[]): void {
  if (legs.length === 0) throw new Error("allocation must have at least one leg");
  const seen = new Set<string>();
  let sum = 0;
  for (const l of legs) {
    if (!Number.isInteger(l.weightBps) || l.weightBps <= 0) throw new Error("weightBps must be a positive integer");
    if (!Number.isInteger(l.rangeWidthBps) || l.rangeWidthBps <= 0 || l.rangeWidthBps > 0xffff)
      throw new Error("rangeWidthBps out of range");
    const k = l.poolId.toLowerCase();
    if (seen.has(k)) throw new Error(`duplicate pool ${l.poolId}`);
    seen.add(k);
    sum += l.weightBps;
  }
  if (sum !== BPS) throw new Error(`weights must sum to ${BPS}, got ${sum}`);
}

export function allocationHash(legs: AllocationLeg[]): Hex {
  validateAllocation(legs);
  return keccak256(
    encodeAbiParameters(LEG_ARRAY_ABI, [
      legs.map((l) => ({ poolId: l.poolId, weightBps: l.weightBps, rangeWidthBps: l.rangeWidthBps })),
    ]),
  );
}

/** V3 プールアドレス → Registry 上の poolId（bytes32, 左を0埋め） */
export function v3PoolId(pool: Hex): Hex {
  return pad(pool, { size: 32 });
}

/**
 * 入金額を各ペアに配分する（/plans/{id}/quote 用）。
 * 端数は最大配分のペアに寄せ、合計が入金額と一致するようにする。
 */
export function splitByWeights(amount: MicroUsd, legs: AllocationLeg[]): MicroUsd[] {
  validateAllocation(legs);
  const parts = legs.map((l) => (amount * BigInt(l.weightBps)) / BigInt(BPS));
  const rest = amount - parts.reduce((a, b) => a + b, 0n);
  let maxIdx = 0;
  legs.forEach((l, i) => {
    if (l.weightBps > legs[maxIdx]!.weightBps) maxIdx = i;
  });
  parts[maxIdx] = parts[maxIdx]! + rest;
  return parts;
}
