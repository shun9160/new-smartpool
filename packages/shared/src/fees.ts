/**
 * 手数料の配分（仕様書 3.4 / FeeDistributor と同じ計算）。
 * 持ち主以外の取り分は floor(amount × bps / 10000)、残り（端数含む）が持ち主。
 */
export interface FeeRecipientShare {
  recipient: string;
  bps: number;
}

export interface FeeSplit {
  user: bigint;
  others: { recipient: string; amount: bigint }[];
}

export function splitFees(amount: bigint, others: FeeRecipientShare[]): FeeSplit {
  const totalBps = others.reduce((a, o) => a + o.bps, 0);
  if (totalBps > 10_000) throw new Error("recipient bps exceed 10000");
  const parts = others.map((o) => ({ recipient: o.recipient, amount: (amount * BigInt(o.bps)) / 10_000n }));
  const user = amount - parts.reduce((a, p) => a + p.amount, 0n);
  return { user, others: parts };
}
