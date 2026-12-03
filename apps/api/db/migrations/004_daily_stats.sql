-- 集計ジョブ（services/aggregator）の日次集計

-- 日末のポジションの状態。翌日の「その日に発生した手数料 = 日末の未回収 − 日初の未回収 + 回収額」（7.1）の日初側に使う
CREATE TABLE daily_position_snapshots (
  vault_id       BIGINT        NOT NULL REFERENCES vaults(id),
  position_index INTEGER       NOT NULL,
  date           DATE          NOT NULL,                 -- 対象日（UTC）。この日の終わりの状態
  amount0        NUMERIC(78,0) NOT NULL,
  amount1        NUMERIC(78,0) NOT NULL,
  unclaimed0     NUMERIC(78,0) NOT NULL,
  unclaimed1     NUMERIC(78,0) NOT NULL,
  in_range       BOOLEAN       NOT NULL,
  PRIMARY KEY (vault_id, position_index, date)
);

-- レンジ内率（7.1）を出すための定期サンプル（1 時間ごと）
CREATE TABLE range_samples (
  vault_id       BIGINT      NOT NULL REFERENCES vaults(id),
  position_index INTEGER     NOT NULL,
  sampled_at     TIMESTAMPTZ NOT NULL,
  in_range       BOOLEAN     NOT NULL,
  PRIMARY KEY (vault_id, position_index, sampled_at)
);
CREATE INDEX range_samples_time_idx ON range_samples (vault_id, sampled_at);

-- プール手数料などの取得元が決まるまで想定APRは入らないことがある（実績APRだけの行を作る）
ALTER TABLE plan_apr ALTER COLUMN expected_apr_low DROP NOT NULL;
ALTER TABLE plan_apr ALTER COLUMN expected_apr_high DROP NOT NULL;
-- 想定APRの日次値。幅（aprBand）を直近30日のこの値から出す
ALTER TABLE plan_apr ADD COLUMN expected_apr_mid NUMERIC(12,8);
