# SmartPool V2 仕様の要点と実装メモ

元の仕様書: 「SmartPool V2 システム仕様書」（2026-12-03）。ここには実装に必要な要点と、実装時に決めたこと・仕様との差分を書く。

## 範囲

- 作り直す: 接続・共通 / ダッシュボード / ポジション / 設定 / スワップ / プラン選択（新規）/ 乗り換え（新規）
- 範囲外: マイページ・管理画面・エージェンシー画面・紹介報酬計算（既存システム。連携APIでつなぐ）
- チェーン: Base, Robinhood Chain。DEX: Uniswap V3 / V4

## コントラクト（3 章）

| コントラクト | 更新方式 | 管理者 | ファイル |
|---|---|---|---|
| VaultFactory | UUPS | Safe（2/3） | `contracts/src/VaultFactory.sol` |
| VaultBeacon | ビーコン | タイムロック 24h | `contracts/src/VaultBeacon.sol` |
| Vault | ビーコン経由 | — | `contracts/src/Vault.sol` |
| Registry | UUPS | タイムロック 24h（keeper 停止のみ Safe が即時） | `contracts/src/Registry.sol` |
| PlanRouter | 差し替え式（Registry） | — | `contracts/src/PlanRouter.sol` |
| FeeDistributor | UUPS | タイムロック 24h | `contracts/src/FeeDistributor.sol` |

### 実装で決めたこと / 仕様との差分

1. **プロトコル操作はアダプタへの delegatecall**。Vault は `ILiquidityAdapter`（Registry に登録、タイムロックで変更）を delegatecall し、
   NFT ポジションもトークンも常に Vault が持つ。アダプタはポジション作成時に Vault 側へ固定するので、Registry からアダプタが外れても既存ポジションは解除できる。
2. **PlanRouter は資産を持たない検証役**。仕様書は「PlanRouter を通じてスワップとポジション作成を一括実行」だが、資産を Vault の外に出さないため
   実際の操作は Vault 内で行い、PlanRouter は「今回各ペアに入れた USD 額が配分率 ± 許容幅に収まるか」を検証する（不変条件3）。差し替え可能。
3. **プランは Registry に公開した版だけ選べる**。`Registry.setPlanVersion(planId, version, hash)`（タイムロック）で公開し、同じ版の上書きは不可。
   `Vault.setMode` は Registry の値と一致するハッシュしか受け付けない。
4. **`KeeperActionRejected` イベントは出せない**。拒否は revert（カスタムエラーに理由が入る）で、revert した取引のイベントは残らないため。
   Bot は送信前の eth_call で拒否理由を取得し `keeper_jobs` に記録する（4.4）。→ 仕様書 3.5 の修正が必要（要確認）。
5. **複利の対象**は FeeDistributor から戻ってきた持ち主取り分（`pendingCompound`）だけ。未配分の入金残高を巻き込まない。
6. **緊急引き出し**は FeeDistributor が失敗しても止めない（その場合手数料も持ち主へ。`FeeDistributionFailed` イベント）。
7. **持ち主以外の取り分の合計上限** `Registry.MAX_OTHERS_BPS = 5000`（50%）を仮置き（要確認）。
8. **keeper の日次上限**: 回数（`Limits.maxOpsPerDay`、Vault ごと）と、スワップ額（`tokenDailyLimit[token]`、Vault ごと）。`tokenDailyLimit` 未設定（0）のトークンは keeper がスワップできない。
9. **持ち主の操作にも**許可プール・スリッページ・価格ずれのチェックをかける（入出金・緊急引き出しを除く）。
10. **ホワイトリストから外れた場合**: 入金・新規ポジション作成・Vault 作成は不可。出金・ペアを閉じる・緊急引き出しは可（9.1-3）。
11. V4 の poolId は `keccak256(abi.encode(currency0, currency1, fee, tickSpacing, hooks))`（= Uniswap の PoolId）。ネイティブ ETH（currency0 = 0）は MVP では未対応（WETH を使う）。

### 未実装（次の段階）

- `IPriceOracle` の本実装（V3 は observe による TWAP、V4 はフック無しのため別途。USD 価格の取得元は要確認）
- Uniswap V4 アダプタ
- 配分ズレの調整（4.3）に必要な「一部解除」操作
- メインネットフォークでの結合テスト（11.1）

## Bot（4 章）・集計（7 章）

計算式は `packages/shared` に実装済み:

- `metrics.ts`: ポジション価値・総資産・24H収益・累計・稼働日数・月間平均・推定年率（7日、参考値判定）・プール年率・実績年率（30日）・収益推移
- `rebalance.ts`: レンジ外の時刻記録、遅延判定、新レンジ（中心 / スワップなしは片側）、最低受取額
- `drift.ts`: 配分ズレ判定（初期 10 ポイント、要確認）と「多すぎ → 少ない」移動計画（上限つき）
- `fees.ts`: 手数料配分（コントラクトと同じ切り捨て、端数は持ち主）
- `planApr.ts`: ペア想定APR・配分加重・幅（暫定: 平均±標準偏差、要確認）・実績APR

## DB（5 章）

`apps/api/db/migrations/001_init.sql`。仕様書の 16 テーブル + 連携API呼び出し記録 `partner_api_logs`（6.3「呼び出し元・内容・結果を記録」）。
公開済みの `plan_versions` はトリガーで更新・削除を禁止。

## 要確認事項（12 章）

仕様書 12 章の一覧に加え、実装で出てきたもの:

- `KeeperActionRejected` イベントの扱い（上記 4）
- 持ち主以外の取り分の上限（上記 7）
- `rangeWidthBps` の定義（実装ではレンジ全体の幅。600 = 現在価格 ±3%）
