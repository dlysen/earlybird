-- Token ownership (owner() / getOwner()), one row per token, refreshed by the engine's
-- OwnershipWatcher: at detection, then +1 m, +5 m, +15 m, +60 m until renounced.
CREATE TABLE IF NOT EXISTS token_ownership (
  chain_id      INT UNSIGNED NOT NULL,
  token         CHAR(42)     NOT NULL,
  status        ENUM('renounced','owned','none','unknown') NOT NULL,
  owner         CHAR(42)     NULL,
  method        VARCHAR(16)  NULL,
  checked_at    DATETIME(3)  NOT NULL,
  renounced_at  DATETIME(3)  NULL,
  PRIMARY KEY (chain_id, token),
  KEY ix_ownership_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
