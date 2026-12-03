-- 集計サービス（services/aggregator）のイベント取り込み

-- チェーンごとの取り込み済みブロック
CREATE TABLE indexer_cursors (
  chain       chain_id    PRIMARY KEY,
  last_block  BIGINT      NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- FeeDistributionFailed（緊急引き出し時に FeeDistributor が失敗した）を記録できるようにする
ALTER TABLE vault_events DROP CONSTRAINT vault_events_kind_check;
ALTER TABLE vault_events ADD CONSTRAINT vault_events_kind_check CHECK (kind IN (
  'deposit','withdraw','mode_set','settings_updated','position_opened','liquidity_added',
  'position_closed','rebalanced','swapped','fees_collected','fees_distributed','compounded',
  'allocated','paused','unpaused','fee_distribution_failed'));

-- USD 額はイベント取り込み時には決めない（その時点の価格を後から集計ジョブで入れる）
ALTER TABLE fee_distributions ALTER COLUMN total_usd DROP NOT NULL;

-- 集計ジョブで日ごとに引くため
CREATE INDEX vault_events_kind_time_idx ON vault_events (kind, occurred_at);
