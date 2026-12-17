-- Token name / symbol / decimals as the contract reports them, read once per launch with the checks.
ALTER TABLE launch_checks
  ADD COLUMN IF NOT EXISTS token_name     VARCHAR(64) NULL AFTER checked_at,
  ADD COLUMN IF NOT EXISTS token_symbol   VARCHAR(32) NULL AFTER token_name,
  ADD COLUMN IF NOT EXISTS token_decimals TINYINT UNSIGNED NULL AFTER token_symbol;
