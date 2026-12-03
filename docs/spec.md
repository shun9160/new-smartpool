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

### 価格オラクル（`contracts/src/oracles/UniswapV3TwapOracle.sol`）

- V3 の許可プールはそのプールの TWAP（既定 30 分）。V4 の許可プールは同じペアの V3 プールを「参照プール」として登録する
- 価格ずれは tick 差で近似（1 tick ≈ 1 bps）
- USD 換算: USD 連動トークンは 1 ドル、それ以外は USD 連動トークンとのプール 1 つを経由（`usdRoute`）。外部価格 API の予備は未実装（取得元は要確認）
- 使うプールは observationCardinality を TWAP 期間に足りるだけ増やしておく必要がある（運用手順）

### 未実装（次の段階）

- Uniswap V4 アダプタ
- 配分ズレの調整（4.3）に必要な「一部解除」操作
- メインネットフォークでの結合テスト（11.1）

## Bot（4 章, `services/keeper`）

| ジョブ | 間隔 | 実装 |
|---|---|---|
| 初回配分 | 1 分ごとにプラン Vault の未配分残高（残高 − 複利待ち）を確認 | 単一トークンの入金でも、leg のプールを使ってスワップしてから配分。足りない分は全 leg を同じ比率で縮める |
| レンジ監視・リバランス | 1 分 | レンジ外の時刻を DB に記録し、遅延を超えたら置き直す。スワップ量は新レンジの比率から計算し、最低受取額は TWAP × (1 − 上限) |
| 手数料回収・複利 | 1 日 | 未回収手数料を Vault からの collect の eth_call で取得し、下限以上だけ回収。複利 ON なら続けて compound |
| 配分ズレ | 1 日 | **検知と通知のみ**。調整に必要な部分解除の関数がコントラクトに無いため |
| 健全性チェック | 5 分 | RPC・ガス残高。残高不足なら回収・複利を止める（リバランスは続ける） |

- 送信前に必ず eth_call で試算。コントラクトの拒否はその回は送らずに理由を記録（再試行しない）、通信・送信の失敗は 1 分後に再試行（最大 3 回）
- 同じ Vault で 3 回連続失敗したら自動操作を停止して通知（`keeper_vault_state`）
- 同じ Vault への操作は同時に 1 つまで。ノンスは viem の nonceManager で一元管理。RPC は主・予備の fallback
- 鍵: `RemoteSigner` interface（KMS 用）を用意。KMS ベンダーが未確定なので実装はまだ。開発用のローカル鍵は本番では起動を拒否する
- AI Range / AI Swap / スマートレンジ / スマートスワップは従来型と同じ扱い（4.2-5, 要確認）
- 通知: Telegram（メールは未実装）
- 未確認: 実チェーン・フォークでの動作（viem 実装 `ViemGateway` はテスト未実施）

## 集計（7 章, `services/aggregator`）

| ジョブ | 間隔 | 実装 |
|---|---|---|
| イベント取り込み | 30 秒 | Factory / Registry / FeeDistributor / 全 Vault のログ → `vaults` `vault_settings` `vault_plans` `positions` `allowed_pools` `vault_events` `fee_distributions`。1 チャンク = 1 トランザクション（`indexer_cursors` も同時に更新）。新しいブロック 10 個は取り込まない（巻き戻り対策, 要調整） |
| 日次集計 | 10 分ごとに確認 | 前日（UTC）分の `daily_vault_stats`。取り込みが 00:00 UTC を過ぎてから実行。締め切り（2 時間）までに読めなかった Vault は `status = 'failed'` |
| プランAPR | 日次集計に変化があったとき | `plan_apr` の実績APR（7日・30日）。想定APRはプールの数値の取得元が決まるまで空欄 |
| レンジ内サンプル | 1 時間 | `range_samples`。`in_range_ratio` = その日のサンプルのうちレンジ内の割合（サンプルが無ければ日末の状態） |

### 実装で決めたこと / 要確認

1. **日末の状態はチェーンの「今」を読む**（日が変わった直後に実行）。過去時点の値は読めないので、日をさかのぼった再計算はできない。
   失敗した日は `failed` で残し、翌日の手数料は前日の記録が無いので「未回収の全額」を翌日分として数える（取りこぼしはしないが日がずれる）。
2. **その日に発生した手数料**は `daily_position_snapshots`（前日の日末の未回収）＋ その日の `FeesCollected` から計算。
3. **入出金・手数料配分の USD 額は日末の価格**で入れる（`price_snapshots` に記録）。取引時点の価格にするかは要確認（仕様書 7.2）。
4. **純入金額** = 日末までの入金の USD 額 − 出金の USD 額（全期間の合計）。累計収益 = 前回の確定集計の累計 + その日のユーザー取り分。
5. **ユーザー取り分**は Registry の区分ごとの配分（`getCategoryConfig`）の合計 bps を使う。
6. **チェーン上の planId = DB の `plans.id`** として `vault_plans` を作る（Registry.setPlanVersion をその番号で発行する運用, 要確認）。
7. **想定APRに必要なプールの過去30日の手数料・流動性の取得元**（サブグラフ等）が未定。`PoolStatsSource` を差し替えれば入る。リバランス・スワップ費用率も要確認（既定 0）。
8. V4 のポジションは集計も未対応（V4 アダプタと一緒に対応）。
9. 未確認: 実チェーン・フォークでの動作（`ViemLogSource` / `ViemStatsGateway` はテスト未実施）。

計算式は `packages/shared` に実装済み:

- `metrics.ts`: ポジション価値・総資産・24H収益・累計・稼働日数・月間平均・推定年率（7日、参考値判定）・プール年率・実績年率（30日）・収益推移
- `rebalance.ts`: レンジ外の時刻記録、遅延判定、新レンジ（中心 / スワップなしは片側）、最低受取額
- `drift.ts`: 配分ズレ判定（初期 10 ポイント、要確認）と「多すぎ → 少ない」移動計画（上限つき）
- `fees.ts`: 手数料配分（コントラクトと同じ切り捨て、端数は持ち主）
- `planApr.ts`: ペア想定APR・配分加重・幅（暫定: 平均±標準偏差、要確認）・実績APR

## DB（5 章）

`apps/api/db/migrations/001_init.sql`。仕様書の 16 テーブル + 連携API呼び出し記録 `partner_api_logs`（6.3「呼び出し元・内容・結果を記録」）。
公開済みの `plan_versions` はトリガーで更新・削除を禁止。

- `002_keeper_state.sql`: Bot の状態
- `003_indexer.sql`: 取り込み位置 `indexer_cursors`、`vault_events.kind` に `fee_distribution_failed` を追加、`fee_distributions.total_usd` を後から入れられるように
- `004_daily_stats.sql`: `daily_position_snapshots`、`range_samples`、`plan_apr` の想定APRを空欄可に + `expected_apr_mid`

## 要確認事項（12 章）

仕様書 12 章の一覧に加え、実装で出てきたもの:

- `KeeperActionRejected` イベントの扱い（上記 4）
- 持ち主以外の取り分の上限（上記 7）
- `rangeWidthBps` の定義（実装ではレンジ全体の幅。600 = 現在価格 ±3%）
- 集計: USD 換算の価格時点、planId と `plans.id` の対応、想定APRのプール数値の取得元とリバランス費用率（上記「集計」の 3, 6, 7）
