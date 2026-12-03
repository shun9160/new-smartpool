/**
 * 集計の計算式（仕様書 7.1 数値の定義）。すべて副作用のない関数。
 * 金額は microUSD（bigint）、年率は小数（0.12 = 12%）で返す。
 */
import type { MicroUsd } from "./types.js";

const DAY_MS = 86_400_000;

export interface TokenHolding {
  amount: bigint;
  decimals: number;
  priceMicroUsd: MicroUsd;
}

function sumUsd(items: TokenHolding[]): MicroUsd {
  return items.reduce((acc, t) => acc + (t.amount * t.priceMicroUsd) / 10n ** BigInt(t.decimals), 0n);
}

/** ポジション価値 = LPポジション内のトークン量 × USD価格 の合計（未回収手数料・Vault残高は含めない） */
export function positionValue(positionTokens: TokenHolding[]): MicroUsd {
  return sumUsd(positionTokens);
}

/** 総資産 = ポジション価値 + Vault残高 + 未回収手数料のユーザー取り分 */
export function totalAssets(args: {
  positionValue: MicroUsd;
  vaultBalances: TokenHolding[];
  unclaimedFeesUserShare: MicroUsd;
}): MicroUsd {
  return args.positionValue + sumUsd(args.vaultBalances) + args.unclaimedFeesUserShare;
}

/**
 * その日に発生した手数料 = (日末の未回収手数料 − 日初の未回収手数料) + その日に回収した額
 * トークン単位で計算する（USD換算は呼び出し側で日次価格を使う）。
 */
export function dailyFeesAccrued(args: {
  unclaimedStart: bigint;
  unclaimedEnd: bigint;
  collectedDuringDay: bigint;
}): bigint {
  const v = args.unclaimedEnd - args.unclaimedStart + args.collectedDuringDay;
  // ポジションを閉じた日に未回収がリセットされた場合などは回収額側に含まれるため負にはならない想定。
  // 念のため負値は 0 に丸める。
  return v < 0n ? 0n : v;
}

/** ユーザー取り分（bps）を適用。端数はユーザー側（6. 端数は持ち主に戻す） */
export function userShare(totalFee: MicroUsd, othersBps: number): MicroUsd {
  const others = (totalFee * BigInt(othersBps)) / 10_000n;
  return totalFee - others;
}

/** 累計収益 = 運用開始からの24H収益の合計 */
export function cumulativeEarnings(daily24h: MicroUsd[]): MicroUsd {
  return daily24h.reduce((a, b) => a + b, 0n);
}

/** UTC日付（YYYY-MM-DD） */
export function utcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** 稼働日数 = 最初のポジション作成日からの日数（作成日を1日目とする） */
export function activeDays(firstPositionAt: Date, asOf: Date): number {
  const start = Date.parse(utcDate(firstPositionAt));
  const end = Date.parse(utcDate(asOf));
  if (end < start) return 0;
  return Math.floor((end - start) / DAY_MS) + 1;
}

/** 月間平均 = 累計収益 ÷ 稼働日数 × 30 */
export function monthlyAverage(cumulative: MicroUsd, days: number): MicroUsd {
  if (days <= 0) return 0n;
  return (cumulative * 30n) / BigInt(days);
}

function ratio(num: MicroUsd, den: MicroUsd): number {
  if (den <= 0n) return 0;
  // 精度確保のため 1e12 倍してから割る
  return Number((num * 1_000_000_000_000n) / den) / 1e12;
}

function average(values: MicroUsd[]): MicroUsd {
  if (values.length === 0) return 0n;
  return values.reduce((a, b) => a + b, 0n) / BigInt(values.length);
}

export interface AprResult {
  apr: number;
  /** 計算に使った日数 */
  days: number;
  /** 期間が規定に満たないため「参考値」と表示する */
  isReference: boolean;
}

/**
 * 推定年率（ポジションごと）= 直近7日の手数料発生額 ÷ 直近7日の平均ポジション価値 × 365/7
 * 作成から7日未満はその日数で計算し「参考値」とする。
 * dailyFees / dailyPositionValues は古い順の日次値（最大7件を末尾から使う）。
 */
export function estimatedPositionApr(dailyFees: MicroUsd[], dailyPositionValues: MicroUsd[]): AprResult {
  return windowApr(dailyFees, dailyPositionValues, 7);
}

/** 実績年率 = 直近30日の24H収益の合計 ÷ 直近30日の平均ポジション価値 × 365/30 */
export function realizedApr(daily24h: MicroUsd[], dailyPositionValues: MicroUsd[]): AprResult {
  return windowApr(daily24h, dailyPositionValues, 30);
}

function windowApr(earnings: MicroUsd[], values: MicroUsd[], window: number): AprResult {
  const days = Math.min(window, earnings.length, values.length);
  if (days === 0) return { apr: 0, days: 0, isReference: true };
  const e = earnings.slice(-days).reduce((a, b) => a + b, 0n);
  const avg = average(values.slice(-days));
  return { apr: (ratio(e, avg) * 365) / days, days, isReference: days < window };
}

/** プール年率（フルレンジ）= プール全体の直近24時間の手数料 ÷ プールのTVL × 365 */
export function poolFullRangeApr(fees24h: MicroUsd, tvl: MicroUsd): number {
  return ratio(fees24h, tvl) * 365;
}

export interface EarningsPoint {
  date: string;
  cumulativeEarnings: MicroUsd;
  netDeposit: MicroUsd;
}

/** 収益推移 = 日ごとの累計収益と純入金額（入金 − 出金）の2系列 */
export function earningsSeries(
  days: { date: string; earnings24h: MicroUsd; deposits: MicroUsd; withdrawals: MicroUsd }[],
): EarningsPoint[] {
  let cum = 0n;
  let net = 0n;
  return days.map((d) => {
    cum += d.earnings24h;
    net += d.deposits - d.withdrawals;
    return { date: d.date, cumulativeEarnings: cum, netDeposit: net };
  });
}
