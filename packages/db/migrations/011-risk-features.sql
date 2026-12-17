-- Risk features (Phase 4, docs/risk-study.md): one row per launch, computed when a book or lane would
-- enter (source = live) or rebuilt later from chain logs (source = backfill). Holders at entry, owner
-- powers in the bytecode, transfer tax / large-size sim, and the 0-100 score with the marks behind it.
-- Only rules the study proves refuse entries (RISK_RULES); everything else is measurement.
CREATE TABLE IF NOT EXISTS risk_features (
  launch_id         VARCHAR(160) NOT NULL,
  token             CHAR(42)     NOT NULL,
  source            ENUM('live','backfill') NOT NULL,
  at_block          BIGINT UNSIGNED NULL,
  score             TINYINT UNSIGNED NOT NULL,
  marks             JSON         NOT NULL CHECK (JSON_VALID(marks)),
  holders           INT UNSIGNED NULL,
  top1_bps          INT UNSIGNED NULL,
  top10_bps         INT UNSIGNED NULL,
  insider_bps       INT UNSIGNED NULL,
  early_bps         INT UNSIGNED NULL,
  same_block_buyers INT UNSIGNED NULL,
  first3_buyers     INT UNSIGNED NULL,
  code_size         INT UNSIGNED NULL,
  transfer_tax_bps  INT UNSIGNED NULL,
  big_sell_ok       BOOLEAN      NULL,
  big_sell_tax_bps  INT UNSIGNED NULL,
  latency_ms        INT UNSIGNED NOT NULL,
  features          JSON         NOT NULL CHECK (JSON_VALID(features)),
  created_at        DATETIME(3)  NOT NULL,
  PRIMARY KEY (launch_id),
  KEY ix_risk_at (created_at),
  KEY ix_risk_score (score)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
