-- Red flags by token name / symbol: copycat series (P=NIS, GrokBot …) relaunch with a new contract,
-- new code and fresh wallets every time; only the name repeats. Value = NFKC, trimmed, lower case.
ALTER TABLE red_flags
  MODIFY COLUMN kind ENUM('suffix','code','launcher','wallet','token','name') NOT NULL;
