-- Sell probes (docs/exit-sweep.md): a timeline of "could we still sell this token now?" for every held
-- token (real book + shadow lanes), so backtests know WHEN a token turned unsellable instead of only
-- seeing it when an exit was tried. kind = sell-sim (periodic round-trip sell sim, shared across lanes)
-- or emergency (first pool pull / drain / forged supply seen while holding: the rug moment).
CREATE TABLE IF NOT EXISTS sell_probes (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  launch_id     VARCHAR(160) NOT NULL,
  token         CHAR(42)     NOT NULL,
  block         BIGINT UNSIGNED NULL,
  held_ms       INT UNSIGNED NOT NULL,
  kind          ENUM('sell-sim','emergency') NOT NULL,
  ok            BOOLEAN      NOT NULL,
  stage         VARCHAR(16)  NULL,
  detail        VARCHAR(160) NULL,
  sell_tax_bps  INT          NULL,
  multiple      DOUBLE       NULL,
  peak          DOUBLE       NULL,
  created_at    DATETIME(3)  NOT NULL,
  PRIMARY KEY (id),
  KEY ix_probes_launch (launch_id, created_at),
  KEY ix_probes_at (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
