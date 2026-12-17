-- earlybird (LaunchHunter) 001 — core schema (spec §8), shared MariaDB 10.11.
-- Idempotent: safe to re-run (`make migrate PROJECT=earlybird` has no tracking table).
-- Types: wei/raw amounts DECIMAL(65,0); prices DECIMAL(38,18); times DATETIME(3) UTC;
-- addresses CHAR(42) lowercase; tx/pool ids CHAR(66); arrays/objects JSON.

CREATE TABLE IF NOT EXISTS launches (
  id               VARCHAR(160)  NOT NULL,
  chain_id         INT UNSIGNED  NOT NULL,
  source           VARCHAR(20)   NOT NULL,
  token            CHAR(42)      NOT NULL,
  quote            CHAR(42)      NOT NULL,
  pool             VARCHAR(66)   NOT NULL,
  hooks            CHAR(42)      NULL,
  deployer         CHAR(42)      NULL,
  funder           CHAR(42)      NULL,
  liquidity_quote  DECIMAL(65,0) NULL,
  block            BIGINT UNSIGNED NULL,
  tx_hash          CHAR(66)      NULL,
  detected_at      DATETIME(3)   NOT NULL,
  raw              JSON          NULL CHECK (raw IS NULL OR JSON_VALID(raw)),
  PRIMARY KEY (id),
  KEY ix_launches_token (chain_id, token),
  KEY ix_launches_detected (detected_at),
  KEY ix_launches_deployer (deployer)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS verdicts (
  launch_id         VARCHAR(160) NOT NULL,
  pass              BOOLEAN      NOT NULL,
  score             INT          NOT NULL,
  hard_fails        JSON         NOT NULL CHECK (JSON_VALID(hard_fails)),
  flags             JSON         NOT NULL CHECK (JSON_VALID(flags)),
  buy_tax_bps       INT          NULL,
  sell_tax_bps      INT          NULL,
  transfer_tax_bps  INT          NULL,
  sell_ok           BOOLEAN      NULL,
  latency_ms        INT          NOT NULL,
  created_at        DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (launch_id),
  CONSTRAINT fk_verdicts_launch FOREIGN KEY (launch_id) REFERENCES launches (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS orders (
  id             CHAR(36)      NOT NULL,
  launch_id      VARCHAR(160)  NULL,
  mode           ENUM('PAPER','LIVE') NOT NULL,
  side           ENUM('buy','sell')   NOT NULL,
  token          CHAR(42)      NOT NULL,
  size_quote     DECIMAL(65,0) NOT NULL,
  min_out        DECIMAL(65,0) NOT NULL,
  tip            DECIMAL(65,0) NULL,
  builders       JSON          NOT NULL CHECK (JSON_VALID(builders)),
  submit_mode    VARCHAR(20)   NOT NULL,
  tx_hash        CHAR(66)      NULL,
  status         VARCHAR(20)   NOT NULL,
  sent_at        DATETIME(3)   NULL,
  included_block BIGINT UNSIGNED NULL,
  inclusion_ms   INT           NULL,
  stage_ns       JSON          NULL CHECK (stage_ns IS NULL OR JSON_VALID(stage_ns)),
  error          TEXT          NULL,
  PRIMARY KEY (id),
  KEY ix_orders_launch (launch_id),
  KEY ix_orders_sent (sent_at),
  CONSTRAINT fk_orders_launch FOREIGN KEY (launch_id) REFERENCES launches (id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS positions (
  id            CHAR(36)      NOT NULL,
  token         CHAR(42)      NOT NULL,
  pool          VARCHAR(66)   NOT NULL,
  entry_order   CHAR(36)      NOT NULL,
  qty           DECIMAL(65,0) NOT NULL,
  cost_quote    DECIMAL(65,0) NOT NULL,
  status        ENUM('open','closing','closed','trapped') NOT NULL,
  tp_plan       JSON          NULL CHECK (tp_plan IS NULL OR JSON_VALID(tp_plan)),
  sl_pct        DECIMAL(7,4)  NULL,
  opened_at     DATETIME(3)   NOT NULL,
  closed_at     DATETIME(3)   NULL,
  realized_pnl  DECIMAL(65,0) NULL,
  PRIMARY KEY (id),
  KEY ix_positions_status (status),
  KEY ix_positions_token (token),
  CONSTRAINT fk_positions_entry FOREIGN KEY (entry_order) REFERENCES orders (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS trades (
  id           CHAR(36)      NOT NULL,
  position_id  CHAR(36)      NOT NULL,
  side         ENUM('buy','sell') NOT NULL,
  qty          DECIMAL(65,0) NOT NULL,
  quote_amt    DECIMAL(65,0) NOT NULL,
  price        DECIMAL(38,18) NOT NULL,
  tx_hash      CHAR(66)      NULL,
  block        BIGINT UNSIGNED NULL,
  reason       VARCHAR(40)   NOT NULL,
  created_at   DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY ix_trades_position (position_id),
  CONSTRAINT fk_trades_position FOREIGN KEY (position_id) REFERENCES positions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS deployers (
  address     CHAR(42)     NOT NULL,
  first_seen  DATETIME(3)  NOT NULL,
  launches    INT UNSIGNED NOT NULL DEFAULT 0,
  rugs        INT UNSIGNED NOT NULL DEFAULT 0,
  flagged     BOOLEAN      NOT NULL DEFAULT FALSE,
  notes       TEXT         NULL,
  PRIMARY KEY (address)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS blacklist (
  address     CHAR(42)     NOT NULL,
  kind        ENUM('token','deployer','funder') NOT NULL,
  reason      VARCHAR(255) NOT NULL,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (address, kind)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS config (
  `key`       VARCHAR(80)  NOT NULL,
  value       JSON         NOT NULL CHECK (JSON_VALID(value)),
  updated_by  VARCHAR(80)  NOT NULL,
  updated_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS config_audit (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `key`       VARCHAR(80)  NOT NULL,
  old_value   JSON         NULL CHECK (old_value IS NULL OR JSON_VALID(old_value)),
  new_value   JSON         NOT NULL CHECK (JSON_VALID(new_value)),
  changed_by  VARCHAR(80)  NOT NULL,
  changed_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY ix_config_audit_key (`key`, changed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS builder_stats (
  builder       VARCHAR(40)  NOT NULL,
  window_start  DATETIME(3)  NOT NULL,
  sent          INT UNSIGNED NOT NULL DEFAULT 0,
  included      INT UNSIGNED NOT NULL DEFAULT 0,
  p50_ms        INT          NULL,
  p95_ms        INT          NULL,
  PRIMARY KEY (builder, window_start)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
