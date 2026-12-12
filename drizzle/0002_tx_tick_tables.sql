DROP TABLE IF EXISTS entries;
--> statement-breakpoint
DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
CREATE TABLE trading_days (
  date TEXT PRIMARY KEY,
  contract TEXT NOT NULL,
  start_price REAL NOT NULL,
  tick_count INTEGER NOT NULL,
  total_vol REAL NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL
);
--> statement-breakpoint
CREATE TABLE day_ticks (
  date TEXT PRIMARY KEY,
  payload TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE dataset_meta (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  name TEXT NOT NULL,
  missing_json TEXT NOT NULL
);
