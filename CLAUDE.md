# SmartPool V2

現行 SmartPool V（smartpool-v.metax-pro.io）の運用画面を自社で作り直すモノレポ。仕様の要点は `docs/spec.md`。

## 構成（仕様書 2.2）

| フォルダ | 中身 | 状態 |
|---|---|---|
| `contracts` | Solidity（Foundry レイアウト）。Registry / VaultBeacon / Vault / VaultFactory / PlanRouter / FeeDistributor / UniswapV3Adapter / UniswapV3TwapOracle | 実装済み・テストあり |
| `packages/shared` | 共通の型・集計の計算式（副作用のない関数）・コントラクトの ABI（`src/abi`, 自動生成） | 実装済み・テストあり |
| `apps/api` | API サーバー（画面用API・連携API）。`db/migrations` に PostgreSQL スキーマ（001〜004） | スキーマのみ |
| `apps/web` | 運用画面（Next.js / wagmi / viem / Reown AppKit） | 未着手 |
| `services/aggregator` | イベント取り込み（30 秒ごと）・日次集計（毎日 00:00 UTC 過ぎ）・プランAPR・レンジ内サンプル（1 時間ごと） | 実装済み・テストあり（実チェーン未接続） |
| `services/keeper` | Bot（初回配分・リバランス・回収/複利・配分ズレ検知・健全性チェック） | 実装済み・テストあり（実チェーン未接続） |

## コマンド

```bash
pnpm install
pnpm --filter @smartpool/shared test       # 計算式のテスト（vitest）
pnpm --filter @smartpool/contracts test    # コントラクトのテスト（unit / fuzz / invariant）
pnpm --filter @smartpool/contracts export-abi  # コントラクト変更後に ABI を packages/shared へ書き出す
pnpm --filter @smartpool/keeper test       # Bot のテスト（TEST_DATABASE_URL があれば PostgreSQL も）
pnpm --filter @smartpool/aggregator test   # 集計のテスト（TEST_DATABASE_URL があれば PostgreSQL も）
```

- DB を使うテストはテーブルを空にするので、テスト専用の DB を使う。複数パッケージをまとめて流すときは
  `TEST_DATABASE_URL=... pnpm -r --workspace-concurrency=1 --filter '!@smartpool/contracts' test`（同じテーブルを同時に触らないように）

- コントラクトのテストは forge-std 互換。Foundry が入っていれば `cd contracts && forge test` でも動く想定（`foundry.toml` / `remappings.txt` あり）。
  この環境ではコンパイラのダウンロードができないため、Hardhat 3 + npm の `solc`（soljson）で実行している。
- DB スキーマの確認: `apps/api/db/migrations/*.sql` を番号順に `psql -v ON_ERROR_STOP=1 -f` で流す

## 守ること

- **資金を外へ出せるのは Vault の持ち主だけ。keeper は Registry が許可した操作しかできない。** この 2 点をコードとテストで保証することが最重要（仕様書 3 章）。
  `contracts/test/Invariant.t.sol` の不変条件を壊す変更はしない。
- `withdraw` は Registry・オラクル・keeper に依存させない（不変条件5）。
- 金額はトークン最小単位の bigint、USD は microUSD（1e6）の bigint、日時は UTC。
- `allocationHash = keccak256(abi.encode(AllocationLeg[]))`。TS 側は `packages/shared/src/allocation.ts` と必ず一致させる。
- 「要確認」と書かれた数値・仕様は勝手に確定させず、定数やコメントで要確認と分かるようにしておく。
