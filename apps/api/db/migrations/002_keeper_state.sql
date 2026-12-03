-- Bot（keeper）の状態（仕様書 4.5）

-- keeper_jobs はチェーンと Vault アドレスでも引けるようにする（vaults に未登録の Vault でも記録できる）
ALTER TABLE keeper_jobs ADD COLUMN chain chain_id;
ALTER TABLE keeper_jobs ADD COLUMN vault_address TEXT;
CREATE INDEX keeper_jobs_vault_addr_time_idx ON keeper_jobs (chain, vault_address, executed_at DESC);

-- 同じ Vault で3回連続失敗したら自動操作を止め、管理画面の「運用監視」に表示する
CREATE TABLE keeper_vault_state (
  chain                chain_id    NOT NULL,
  vault_address        TEXT        NOT NULL,
  consecutive_failures INTEGER     NOT NULL DEFAULT 0,
  disabled_at          TIMESTAMPTZ,
  disabled_reason      TEXT,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (chain, vault_address)
);
CREATE INDEX keeper_vault_state_disabled_idx ON keeper_vault_state (chain) WHERE disabled_at IS NOT NULL;

-- レンジ外になった時刻（リバランス遅延の判定）
CREATE TABLE keeper_position_state (
  chain              chain_id    NOT NULL,
  vault_address      TEXT        NOT NULL,
  position_index     INTEGER     NOT NULL,
  out_of_range_since TIMESTAMPTZ,
  PRIMARY KEY (chain, vault_address, position_index)
);
