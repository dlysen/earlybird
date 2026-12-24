-- EarlyBird executor events, indexed by the engine (apps/engine/src/users/events.ts). Public BSC RPCs keep
-- only ~37 h of logs (older ranges come back EMPTY), so users' trade history is served from here by the API
-- (GET /users/:address/history), not read from the chain in the browser.
-- One row per log; (chain_id, block, log_index) identifies a log, so re-indexing a range is a no-op (INSERT IGNORE).
CREATE TABLE IF NOT EXISTS eb_events (
  chain_id   INT UNSIGNED    NOT NULL,
  block      BIGINT UNSIGNED NOT NULL,
  log_index  INT UNSIGNED    NOT NULL,
  executor   CHAR(42)        NOT NULL,
  tx_hash    CHAR(66)        NOT NULL,
  event      VARCHAR(40)     NOT NULL,
  user       CHAR(42)        NULL,      -- lower-case; set for per-user events
  lot_id     BIGINT UNSIGNED NULL,
  token      CHAR(42)        NULL,      -- lower-case; Bought / Sold
  args       JSON            NOT NULL CHECK (JSON_VALID(args)),  -- uint256 values as decimal strings
  indexed_at DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (chain_id, block, log_index),
  KEY eb_events_user (executor, user, block),
  KEY eb_events_lot (executor, lot_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
