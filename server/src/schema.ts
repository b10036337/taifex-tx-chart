// Drizzle schema for this space.
//
// Data model: one row per trading day of TX (台指期) near-month tick data,
// imported once from the verified TaifexRPT compact JSON by the seedData
// action. Ticks stay delta-encoded (dt = seconds since previous tick,
// dp = price delta from previous tick, vol = contracts) exactly as the
// source file encodes them; the client decodes and aggregates.

import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

// Per-day summary used for the day selector, the quote strip, and daily candles.
export const tradingDays = sqliteTable("trading_days", {
  date: text("date").primaryKey(), // trading day, YYYY-MM-DD
  contract: text("contract").notNull(), // near-month expiry, e.g. "202612"
  startPrice: real("start_price").notNull(), // price of the day's first tick
  tickCount: integer("tick_count").notNull(),
  totalVol: real("total_vol").notNull(), // contracts; source qty (B+S) already halved
  open: real("open").notNull(),
  high: real("high").notNull(),
  low: real("low").notNull(),
  close: real("close").notNull(),
});

// The day's raw delta-encoded tick arrays, stored as one JSON payload:
// { "dt": number[], "dp": number[], "vol": number[] }.
export const dayTicks = sqliteTable("day_ticks", {
  date: text("date").primaryKey(),
  payload: text("payload").notNull(),
});

// Single-row dataset provenance: source label and the missing-days list
// (JSON array of { date, reason }) carried over from the source file.
export const datasetMeta = sqliteTable("dataset_meta", {
  id: integer("id").primaryKey(),
  source: text("source").notNull(),
  name: text("name").notNull(),
  missingJson: text("missing_json").notNull(),
});

// Per-day cache provenance for the on-demand loading model: where the day
// came from ("seed" = initial import, "github" = GitHub data cache,
// "drive" = parsed straight from Google Drive), whether it still waits to
// be written back to GitHub, and when it entered the cache.
export const dayCacheMeta = sqliteTable("day_cache_meta", {
  date: text("date").primaryKey(), // trading day, YYYY-MM-DD
  origin: text("origin").notNull(), // "seed" | "github" | "drive"
  pendingPush: integer("pending_push").notNull().default(0), // 1 = not yet on GitHub
  loadedAt: text("loaded_at").notNull(), // ISO 8601 instant
});

// Cached load failures (non-trading days, Taifex 404 fake files, corrupt
// uploads): recorded so re-selecting the date does not re-download, until
// the user explicitly retries.
export const loadFailures = sqliteTable("load_failures", {
  date: text("date").primaryKey(),
  stage: text("stage").notNull(), // "github" | "drive"
  reason: text("reason").notNull(),
  attemptedAt: text("attempted_at").notNull(), // ISO 8601 instant
});

// Transient per-date load state for the GitHub agent-fetch step:
// "github_pending" while a spawned agent task fetches the day file through
// the GitHub connector, "github_miss" once it reports the file is absent.
export const loadState = sqliteTable("load_state", {
  date: text("date").primaryKey(),
  status: text("status").notNull(), // "github_pending" | "github_miss"
  detail: text("detail").notNull(),
  updatedAt: text("updated_at").notNull(), // ISO 8601 instant
});

// One row per Drive sync run (daily schedule or the manual 立即同步 button):// when it ran, which dates were added, which were skipped as fake files,
// which failed (with reasons), and a top-level error when the run itself
// could not complete (e.g. the Drive listing was unreachable).
export const syncRuns = sqliteTable("sync_runs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  ranAt: text("ran_at").notNull(), // ISO 8601 instant
  addedJson: text("added_json").notNull(), // string[] of imported dates
  skippedJson: text("skipped_json").notNull(), // { date, reason }[] fake files
  failedJson: text("failed_json").notNull(), // { date, reason }[] real-but-unusable
  error: text("error"), // run-level failure message, null on success
});

// Trade journal (流水帳): one row per round-trip trade. This is also the
// record shape the future backtest engine will write (source="backtest"),
// so entry/exit, sizing, cost parameters and the server-computed PnL
// breakdown are all first-class columns. PnL fields are null while a trade
// is open (exit_time/exit_price null); floating PnL is derived client-side
// from the live/replay price. All money math is recomputed server-side on
// every create/update/import — client-supplied PnL is never trusted.
//   gross_pnl_points = dirSign × (exit − entry) × qty
//   gross_pnl_twd    = gross_pnl_points × point_value (TX: NT$200/point)
//   fees_twd         = fee_per_side × qty × 2 (entry + exit)
//   tax_twd          = (entry_price + exit_price) × point_value × qty × tax_rate
//   net_pnl_twd      = gross_pnl_twd − fees_twd − tax_twd
export const trades = sqliteTable("trades", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  symbol: text("symbol").notNull().default("TX"),
  contract: text("contract").notNull(), // expiry month, e.g. "202612"
  side: text("side", { enum: ["long", "short"] }).notNull(),
  qty: integer("qty").notNull(), // contracts
  entryTime: text("entry_time").notNull(), // ISO 8601 with timezone (Asia/Taipei wall clock)
  entryPrice: real("entry_price").notNull(),
  exitTime: text("exit_time"), // null = still open
  exitPrice: real("exit_price"),
  pointValue: real("point_value").notNull().default(200), // TWD per point
  feePerSide: real("fee_per_side").notNull().default(50), // TWD per contract per side
  taxRate: real("tax_rate").notNull().default(0.00002), // futures transaction tax, 0.002%
  grossPnlPoints: real("gross_pnl_points"),
  grossPnlTwd: real("gross_pnl_twd"),
  feesTwd: real("fees_twd"),
  taxTwd: real("tax_twd"),
  netPnlTwd: real("net_pnl_twd"),
  note: text("note").notNull().default(""),
  source: text("source", { enum: ["manual", "replay", "backtest"] }).notNull().default("manual"),
  createdAt: text("created_at").notNull(), // ISO 8601 instant
  updatedAt: text("updated_at").notNull(), // ISO 8601 instant
});
