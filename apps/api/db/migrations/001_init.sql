-- SmartPool V2 初期スキーマ（仕様書 5. データベース設計）
-- 資産の状態の正は常にチェーン上。DB はその写しと集計結果、プラン定義、Bot 履歴を持つ。
-- 金額: トークンの最小単位の整数 → NUMERIC(78,0)（uint256 が入る桁数）
-- USD:   小数第6位まで → NUMERIC(38,6)
-- 日時:  すべて UTC（TIMESTAMPTZ）

CREATE TYPE chain_id AS ENUM ('base', 'robinhood');
CREATE TYPE protocol AS ENUM ('v3', 'v4');
CREATE TYPE vault_mode AS ENUM ('custom', 'plan_diversified', 'plan_pair');
CREATE TYPE vault_category AS ENUM ('general', 'vip', 'connector');

-- アクセスできるアドレス。連携APIで既存マイページから更新される
CREATE TABLE whitelist (
  chain            chain_id    NOT NULL,
  address          TEXT        NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  source           TEXT        NOT NULL,                 -- 登録元（api_clients.name など）
  registered_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  removed_at       TIMESTAMPTZ,
  robinhood_visible BOOLEAN    NOT NULL DEFAULT false,   -- Robinhood Chain 表示可否
  PRIMARY KEY (chain, address)
);

-- Vault の台帳（VaultCreated イベントから作成）
CREATE TABLE vaults (
  id             BIGSERIAL PRIMARY KEY,
  chain          chain_id       NOT NULL,
  address        TEXT           NOT NULL CHECK (address ~ '^0x[0-9a-f]{40}$'),
  owner_address  TEXT           NOT NULL CHECK (owner_address ~ '^0x[0-9a-f]{40}$'),
  label          TEXT,                                   -- 表示名（チェーンには書かない）
  category       vault_category NOT NULL DEFAULT 'general',
  mode           vault_mode     NOT NULL DEFAULT 'custom',
  created_at     TIMESTAMPTZ    NOT NULL,
  created_block  BIGINT         NOT NULL,
  UNIQUE (chain, address)
);
CREATE INDEX vaults_owner_idx ON vaults (owner_address);

-- 設定の写し（正はチェーン）
CREATE TABLE vault_settings (
  vault_id          BIGINT PRIMARY KEY REFERENCES vaults(id),
  compound          BOOLEAN     NOT NULL,
  rebalance_mode    SMALLINT    NOT NULL CHECK (rebalance_mode BETWEEN 0 AND 3),
  ai_range          BOOLEAN     NOT NULL,
  ai_swap           BOOLEAN     NOT NULL,
  range_width_bps   INTEGER     NOT NULL CHECK (range_width_bps > 0),
  rebalance_delay_sec INTEGER   NOT NULL CHECK (rebalance_delay_sec BETWEEN 0 AND 172800),
  paused            BOOLEAN     NOT NULL DEFAULT false,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- LP ポジション
CREATE TABLE positions (
  id            BIGSERIAL PRIMARY KEY,
  vault_id      BIGINT      NOT NULL REFERENCES vaults(id),
  position_index INTEGER    NOT NULL,                     -- Vault 内の positionId
  pool_id       TEXT        NOT NULL,                     -- bytes32
  protocol      protocol    NOT NULL,
  token_id      NUMERIC(78,0) NOT NULL,
  tick_lower    INTEGER     NOT NULL,
  tick_upper    INTEGER     NOT NULL,
  liquidity     NUMERIC(78,0) NOT NULL DEFAULT 0,
  active        BOOLEAN     NOT NULL DEFAULT true,
  out_of_range_since TIMESTAMPTZ,                        -- リバランス判定用（4.2）
  opened_at     TIMESTAMPTZ NOT NULL,
  closed_at     TIMESTAMPTZ,
  UNIQUE (vault_id, position_index)
);
CREATE INDEX positions_active_idx ON positions (vault_id) WHERE active;

-- 収益計算と履歴表示の元
CREATE TABLE vault_events (
  id            BIGSERIAL PRIMARY KEY,
  vault_id      BIGINT      NOT NULL REFERENCES vaults(id),
  kind          TEXT        NOT NULL CHECK (kind IN (
                  'deposit','withdraw','mode_set','settings_updated','position_opened','liquidity_added',
                  'position_closed','rebalanced','swapped','fees_collected','fees_distributed','compounded',
                  'allocated','paused','unpaused')),
  token         TEXT,
  amount        NUMERIC(78,0),
  amount_usd    NUMERIC(38,6),
  data          JSONB       NOT NULL DEFAULT '{}',
  tx_hash       TEXT        NOT NULL,
  log_index     INTEGER     NOT NULL,
  block_number  BIGINT      NOT NULL,
  occurred_at   TIMESTAMPTZ NOT NULL,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX vault_events_vault_time_idx ON vault_events (vault_id, occurred_at);

-- ダッシュボードと連携APIの元データ（7. 集計仕様）
CREATE TABLE daily_vault_stats (
  vault_id             BIGINT      NOT NULL REFERENCES vaults(id),
  date                 DATE        NOT NULL,                -- 対象日（UTC）
  position_value_usd   NUMERIC(38,6) NOT NULL,
  fees_24h_usd         NUMERIC(38,6) NOT NULL,              -- 総額
  fees_24h_user_usd    NUMERIC(38,6) NOT NULL,              -- ユーザー取り分
  cumulative_earnings_usd NUMERIC(38,6) NOT NULL,
  net_deposit_usd      NUMERIC(38,6) NOT NULL,              -- 入金 − 出金（累計）
  in_range_ratio       NUMERIC(7,6) NOT NULL CHECK (in_range_ratio BETWEEN 0 AND 1),
  status               TEXT        NOT NULL DEFAULT 'final' CHECK (status IN ('provisional','final','failed')),
  computed_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (vault_id, date)
);
CREATE INDEX daily_vault_stats_date_idx ON daily_vault_stats (date);

-- 手数料配分の明細（イベントから作成）
CREATE TABLE fee_distributions (
  id            BIGSERIAL PRIMARY KEY,
  date          DATE        NOT NULL,
  vault_id      BIGINT      NOT NULL REFERENCES vaults(id),
  category      vault_category NOT NULL,
  token         TEXT        NOT NULL,
  total_amount  NUMERIC(78,0) NOT NULL,
  total_usd     NUMERIC(38,6) NOT NULL,
  user_amount   NUMERIC(78,0) NOT NULL,
  recipients    JSONB       NOT NULL,                     -- [{address, amount, usd}]
  tx_hash       TEXT        NOT NULL,
  log_index     INTEGER     NOT NULL,
  UNIQUE (tx_hash, log_index)
);
CREATE INDEX fee_distributions_date_idx ON fee_distributions (date);

-- プラン
CREATE TABLE plans (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT        NOT NULL,
  description   TEXT        NOT NULL DEFAULT '',
  risk_level    SMALLINT    NOT NULL CHECK (risk_level BETWEEN 1 AND 5),
  chain         chain_id    NOT NULL,
  mode          vault_mode  NOT NULL CHECK (mode <> 'custom'),
  display_conditions JSONB  NOT NULL DEFAULT '{}',
  status        TEXT        NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','retired'))
);

-- プランの版。公開後は書き換えない
CREATE TABLE plan_versions (
  id              BIGSERIAL PRIMARY KEY,
  plan_id         BIGINT      NOT NULL REFERENCES plans(id),
  version         INTEGER     NOT NULL,
  allocation      JSONB       NOT NULL,                   -- [{poolId, weightBps, rangeWidthBps}]
  allocation_hash TEXT        NOT NULL,
  min_deposit_usd NUMERIC(38,6) NOT NULL DEFAULT 0,
  published_at    TIMESTAMPTZ,
  UNIQUE (plan_id, version)
);

CREATE FUNCTION forbid_published_plan_update() RETURNS trigger AS $$
BEGIN
  IF OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'published plan_versions are immutable (plan_version_id=%)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER plan_versions_immutable BEFORE UPDATE OR DELETE ON plan_versions
  FOR EACH ROW EXECUTE FUNCTION forbid_published_plan_update();

-- プランの APR（7.4）
CREATE TABLE plan_apr (
  plan_version_id BIGINT     NOT NULL REFERENCES plan_versions(id),
  date            DATE       NOT NULL,                    -- 計算日
  expected_apr_low  NUMERIC(12,8) NOT NULL,
  expected_apr_high NUMERIC(12,8) NOT NULL,
  realized_apr_7d   NUMERIC(12,8),
  realized_apr_30d  NUMERIC(12,8),
  PRIMARY KEY (plan_version_id, date)
);

-- Vault がどのプラン版で運用中か
CREATE TABLE vault_plans (
  vault_id        BIGINT      NOT NULL REFERENCES vaults(id),
  plan_version_id BIGINT      NOT NULL REFERENCES plan_versions(id),
  started_at      TIMESTAMPTZ NOT NULL,
  ended_at        TIMESTAMPTZ,
  PRIMARY KEY (vault_id, started_at)
);
CREATE UNIQUE INDEX vault_plans_current_idx ON vault_plans (vault_id) WHERE ended_at IS NULL;

-- Registry の写し
CREATE TABLE allowed_pools (
  chain         chain_id    NOT NULL,
  pool_id       TEXT        NOT NULL,                     -- V3: プールアドレス(bytes32) / V4: PoolId
  protocol      protocol    NOT NULL,
  pool_address  TEXT,                                     -- V3
  pool_key      JSONB,                                    -- V4: {currency0, currency1, fee, tickSpacing, hooks}
  hooks         TEXT,
  token0        TEXT        NOT NULL,
  token1        TEXT        NOT NULL,
  fee_tier      INTEGER     NOT NULL,
  tick_spacing  INTEGER     NOT NULL,
  enabled       BOOLEAN     NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain, pool_id)
);

-- Bot の実行履歴（画面の「Bot活動履歴」と「リバランス履歴」）。1年以上保管
CREATE TABLE keeper_jobs (
  id            BIGSERIAL PRIMARY KEY,
  job_type      TEXT        NOT NULL CHECK (job_type IN ('allocate','rebalance','collect','compound','drift','health')),
  vault_id      BIGINT      REFERENCES vaults(id),
  tx_hash       TEXT,
  result        TEXT        NOT NULL CHECK (result IN ('success','failed','skipped','simulated_revert')),
  reason        TEXT,
  details       JSONB       NOT NULL DEFAULT '{}',
  executed_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX keeper_jobs_vault_time_idx ON keeper_jobs (vault_id, executed_at DESC);

-- ウォレット署名のログイン（SIWE）
CREATE TABLE siwe_sessions (
  id            UUID        PRIMARY KEY,
  address       TEXT,                                     -- verify 前は NULL
  nonce         TEXT        NOT NULL UNIQUE,
  issued_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  verified_at   TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ
);

-- 連携APIを使う既存システム
CREATE TABLE api_clients (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT        NOT NULL UNIQUE,
  api_key_hash  TEXT        NOT NULL UNIQUE,              -- SHA-256
  allowed_apis  TEXT[]      NOT NULL,                     -- 例: {'whitelist','daily-stats'}
  allowed_ips   INET[]      NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at   TIMESTAMPTZ
);

-- 連携APIの呼び出し記録（呼び出し元・内容・結果）
CREATE TABLE partner_api_logs (
  id            BIGSERIAL PRIMARY KEY,
  client_id     BIGINT      REFERENCES api_clients(id),
  method        TEXT        NOT NULL,
  path          TEXT        NOT NULL,
  request_body  JSONB,
  status        INTEGER     NOT NULL,
  response_summary JSONB,
  remote_ip     INET,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- USD 換算に使った価格の記録（7.2: 後から同じ数字を再現できるように）
CREATE TABLE price_snapshots (
  chain         chain_id    NOT NULL,
  token         TEXT        NOT NULL,
  at            TIMESTAMPTZ NOT NULL,
  price_usd     NUMERIC(38,18) NOT NULL,
  source        TEXT        NOT NULL,                     -- 'peg' | 'pool_twap:<poolId>' | 'external:<name>'
  PRIMARY KEY (chain, token, at)
);
