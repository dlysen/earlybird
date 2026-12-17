-- Scout tokens (docs/scout.md): tokens 48 h+ old that keep passing the Scout standard (gates on LP,
-- contract, sellability, holders, trading, red flags and a public face). One row per token, a check
-- history for trend lines, and Claude research reports. Scout buys are normal positions
-- (profile 'scout'); exit_mode says whether the engine sells them (auto) or the owner does (manual).
CREATE TABLE IF NOT EXISTS scout_tokens (
  chain_id        INT UNSIGNED  NOT NULL,
  token           CHAR(42)      NOT NULL,
  pair            CHAR(42)      NULL,
  source          ENUM('ours','dexscreener') NOT NULL,
  launch_id       VARCHAR(160)  NULL,
  name            VARCHAR(64)   NULL,
  symbol          VARCHAR(32)   NULL,
  pair_created_at DATETIME(3)   NULL,
  status          ENUM('watching','passing','failed','removed') NOT NULL DEFAULT 'watching',
  failed_gate     VARCHAR(32)   NULL,
  fail_reason     VARCHAR(160)  NULL,
  fail_streak     INT UNSIGNED  NOT NULL DEFAULT 0,
  rugged          BOOLEAN       NOT NULL DEFAULT FALSE,
  score           TINYINT UNSIGNED NULL,
  gates           JSON          NULL CHECK (gates IS NULL OR JSON_VALID(gates)),
  links           JSON          NULL CHECK (links IS NULL OR JSON_VALID(links)),
  liq_usd         DOUBLE        NULL,
  vol24_usd       DOUBLE        NULL,
  price_usd       DOUBLE        NULL,
  mcap_usd        DOUBLE        NULL,
  holders         INT UNSIGNED  NULL,
  auto_bought     BOOLEAN       NOT NULL DEFAULT FALSE,
  first_seen      DATETIME(3)   NOT NULL,
  checked_at      DATETIME(3)   NULL,
  passed_at       DATETIME(3)   NULL,
  PRIMARY KEY (chain_id, token),
  KEY ix_scout_status (status, checked_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS scout_checks (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  chain_id    INT UNSIGNED  NOT NULL,
  token       CHAR(42)      NOT NULL,
  status      ENUM('watching','passing','failed','removed') NOT NULL,
  failed_gate VARCHAR(32)   NULL,
  liq_usd     DOUBLE        NULL,
  vol24_usd   DOUBLE        NULL,
  price_usd   DOUBLE        NULL,
  holders     INT UNSIGNED  NULL,
  top10_bps   INT UNSIGNED  NULL,
  created_at  DATETIME(3)   NOT NULL,
  PRIMARY KEY (id),
  KEY ix_scout_checks_token (chain_id, token, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS scout_research (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  chain_id    INT UNSIGNED  NOT NULL,
  token       CHAR(42)      NOT NULL,
  model       VARCHAR(48)   NOT NULL,
  rating      ENUM('legit','unclear','avoid') NOT NULL,
  summary     VARCHAR(600)  NOT NULL,
  report      MEDIUMTEXT    NOT NULL,
  sources     JSON          NOT NULL CHECK (JSON_VALID(sources)),
  cost_usd    DOUBLE        NULL,
  requested_by VARCHAR(80)  NOT NULL,
  created_at  DATETIME(3)   NOT NULL,
  PRIMARY KEY (id),
  KEY ix_scout_research_token (chain_id, token, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE positions
  ADD COLUMN IF NOT EXISTS exit_mode     ENUM('manual','auto') NULL AFTER profile,
  ADD COLUMN IF NOT EXISTS entry_trigger ENUM('manual','auto') NULL AFTER exit_mode;
