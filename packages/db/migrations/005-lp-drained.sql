-- 'drained': the LP is still in place (often locked) but the pool's quote side collapsed, or the pool
-- holds more tokens than the total supply (forged balances dumped in). Counts as rugged.
ALTER TABLE launch_checks
  MODIFY COLUMN lp_status ENUM('burned','locked','partly-locked','dev-held','moved','removed','drained','unknown') NOT NULL,
  ADD COLUMN IF NOT EXISTS supply_forged BOOLEAN NULL AFTER lp_unlock_at;
