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

// One row per Drive sync run (daily schedule or the manual 立即同步 button):
// when it ran, which dates were added, which were skipped as fake files,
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
