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
