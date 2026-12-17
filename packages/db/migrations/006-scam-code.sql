-- Learned scam templates: runtime-code fingerprints (metadata stripped) of tokens whose pool was
-- drained while the LP stayed in place. A new launch with the same code is flagged before its dump.
CREATE TABLE IF NOT EXISTS scam_code (
  code_hash   CHAR(66)    NOT NULL,
  first_token CHAR(42)    NOT NULL,
  rugs        INT         NOT NULL,
  first_seen  DATETIME(3) NOT NULL,
  last_seen   DATETIME(3) NOT NULL,
  PRIMARY KEY (code_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE launch_checks
  ADD COLUMN IF NOT EXISTS code_hash  CHAR(66) NULL AFTER supply_forged,
  ADD COLUMN IF NOT EXISTS known_scam BOOLEAN  NULL AFTER code_hash;
