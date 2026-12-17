-- Per-launch safety + price snapshot, refreshed by the engine's LaunchCheckWatcher
-- (detection, +30 s, 1, 2, 5, 10, 15, 30, 60 min; stops once the LP is removed).
CREATE TABLE IF NOT EXISTS launch_checks (
  launch_id      VARCHAR(160) NOT NULL,
  chain_id       INT UNSIGNED NOT NULL,
  token          CHAR(42)     NOT NULL,
  checked_at     DATETIME(3)  NOT NULL,
  n_checks       INT          NOT NULL,
  mint_status    ENUM('yes','function','no','unknown') NOT NULL,
  mint_by        CHAR(42)     NULL,
  upgradeable    BOOLEAN      NULL,
  lp_status      ENUM('burned','locked','partly-locked','dev-held','moved','removed','unknown') NOT NULL,
  lp_burned_bps  INT          NULL,
  lp_locked_bps  INT          NULL,
  lp_dev_bps     INT          NULL,
  lp_locker      VARCHAR(32)  NULL,
  lp_unlock_at   DATETIME(3)  NULL,   -- NULL with lp_locker set = unknown; 9999-12-31 = effectively forever
  price_launch   DOUBLE       NULL,   -- quote units per whole token
  price_now      DOUBLE       NULL,
  price_max      DOUBLE       NULL,
  mcap_now       DOUBLE       NULL,   -- quote units
  liq_now        DOUBLE       NULL,   -- quote-side reserve, quote units (V2)
  liq_max        DOUBLE       NULL,
  PRIMARY KEY (launch_id),
  KEY ix_checks_token (chain_id, token),
  KEY ix_checks_lp (lp_status),
  CONSTRAINT fk_checks_launch FOREIGN KEY (launch_id) REFERENCES launches (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
