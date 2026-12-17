-- Phase 5 paper trading: what the position manager needs on positions and trades.
-- Amounts in wei (DECIMAL(65,0)); multiples are value-now / cost per token.
ALTER TABLE positions
  ADD COLUMN IF NOT EXISTS launch_id           VARCHAR(160)  NULL AFTER id,
  ADD COLUMN IF NOT EXISTS mode                ENUM('PAPER','LIVE') NOT NULL DEFAULT 'PAPER' AFTER launch_id,
  ADD COLUMN IF NOT EXISTS profile             VARCHAR(16)   NULL AFTER mode,
  ADD COLUMN IF NOT EXISTS symbol              VARCHAR(32)   NULL AFTER token,
  ADD COLUMN IF NOT EXISTS qty_open            DECIMAL(65,0) NULL AFTER qty,
  ADD COLUMN IF NOT EXISTS gas_quote           DECIMAL(65,0) NULL AFTER cost_quote,
  ADD COLUMN IF NOT EXISTS proceeds_quote      DECIMAL(65,0) NULL AFTER gas_quote,
  ADD COLUMN IF NOT EXISTS buy_tax_bps         INT           NULL,
  ADD COLUMN IF NOT EXISTS sell_tax_bps        INT           NULL,
  ADD COLUMN IF NOT EXISTS entry_quote_reserve DECIMAL(65,0) NULL,
  ADD COLUMN IF NOT EXISTS last_multiple       DOUBLE        NULL,
  ADD COLUMN IF NOT EXISTS peak_multiple       DOUBLE        NULL,
  ADD COLUMN IF NOT EXISTS rungs_hit           INT           NULL,
  ADD COLUMN IF NOT EXISTS exit_reason         VARCHAR(160)  NULL,
  ADD COLUMN IF NOT EXISTS updated_at          DATETIME(3)   NULL,
  ADD KEY IF NOT EXISTS ix_positions_opened (opened_at),
  ADD KEY IF NOT EXISTS ix_positions_launch (launch_id);

ALTER TABLE trades
  ADD COLUMN IF NOT EXISTS gas_quote DECIMAL(65,0) NULL AFTER quote_amt,
  ADD COLUMN IF NOT EXISTS multiple  DOUBLE        NULL AFTER price,
  ADD COLUMN IF NOT EXISTS detail    VARCHAR(160)  NULL AFTER reason;
