-- Red flags: patterns and wallets we never trade (see docs/red-flags-study.md).
-- kind:  suffix   = token address ends with value (e.g. 7777)
--        code     = runtime-code fingerprint (codeFingerprint, metadata stripped)
--        launcher = contract the token-creation tx called (a token factory)
--        wallet   = creator, LP adder or funder of a launch
--        token    = one token address
-- source: manual (dashboard), auto (learned from a rug / TRAPPED), study (seeded from the study).
CREATE TABLE IF NOT EXISTS red_flags (
  id         INT UNSIGNED NOT NULL AUTO_INCREMENT,
  kind       ENUM('suffix','code','launcher','wallet','token') NOT NULL,
  value      VARCHAR(66)  NOT NULL,
  reason     VARCHAR(255) NOT NULL,
  source     ENUM('manual','auto','study') NOT NULL DEFAULT 'manual',
  enabled    BOOLEAN      NOT NULL DEFAULT TRUE,
  hits       INT UNSIGNED NOT NULL DEFAULT 0,
  last_hit   DATETIME(3)  NULL,
  created_by VARCHAR(80)  NOT NULL DEFAULT 'system',
  created_at DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_red_flags (kind, value),
  KEY ix_red_flags_source (source)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- who is behind a launch: creator (token-creation tx sender) = deployer, its funder,
-- the LP adder (liquidity tx sender) and the launcher contract the creation tx called
ALTER TABLE launches
  ADD COLUMN IF NOT EXISTS lp_adder CHAR(42) NULL AFTER funder,
  ADD COLUMN IF NOT EXISTS launcher CHAR(42) NULL AFTER lp_adder,
  ADD KEY IF NOT EXISTS ix_launches_funder (funder),
  ADD KEY IF NOT EXISTS ix_launches_launcher (launcher);
