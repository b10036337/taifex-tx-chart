// Actions for the TX near-month tick charting terminal.
//
// Data flow: `seedData` imports the verified TaifexRPT compact tick JSON
// (embedded in the server bundle as gzip+base64 in ./seed-data.ts) into the
// DB exactly once. `getDataset` returns per-day summaries plus provenance;
// `getDayTicks` returns one trading day's delta-encoded ticks for replay.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { SeedContracts } from "@space/privileged";
import * as schema from "./schema";

const daySummary = z.object({
  date: z.string(),
  contract: z.string(),
  startPrice: z.number(),
  tickCount: z.number(),
  totalVol: z.number(),
  open: z.number(),
  high: z.number(),
  low: z.number(),
  close: z.number(),
});

const datasetResponse = z.object({
  seeded: z.boolean(),
  source: z.string(),
  name: z.string(),
  days: z.array(daySummary),
  missing: z.array(z.object({ date: z.string(), reason: z.string() })),
  totalTicks: z.number(),
});

const dayTicksResponse = z.object({
  date: z.string(),
  contract: z.string(),
  startPrice: z.number(),
  tickCount: z.number(),
  // Delta-encoded tick arrays as one JSON string: { dt, dp, vol }.
  // dt: seconds since the previous tick (base = previous calendar day 15:00).
  // dp: price delta since the previous tick, starting from startPrice.
  // vol: contracts (source quantity B+S already divided by 2 upstream).
  payload: z.string(),
});

const seedResponse = z.object({
  seeded: z.boolean(), // true when this call performed the import
  dayCount: z.number(),
  totalTicks: z.number(),
});

type SeedDay = {
  date: string;
  contract: string;
  start_price: number;
  dt: number[];
  dp: number[];
  vol: number[];
};

type SeedFile = {
  symbol: string;
  name: string;
  source: string;
  missing: { date: string; reason: string }[];
  days: SeedDay[];
};

export const Actions = {
  seedData: defineAction({
    description:
      "Imports the verified TX near-month tick dataset (2026-11-12 to 2026-12-11, 21 trading days) into the database once; later calls are no-ops that report the stored counts.",
    request: z.object({}),
    response: seedResponse,
    privileged: [SeedContracts.unpackSeedPayload],
    handler: async (ctx): Promise<z.infer<typeof seedResponse>> => {
      const db = ctx.db<typeof schema>();
      const existing = await db.select().from(schema.tradingDays);
      if (existing.length > 0) {
        return {
          seeded: false,
          dayCount: existing.length,
          totalTicks: existing.reduce((sum, d) => sum + d.tickCount, 0),
        };
      }

      const { json } = await ctx.executePrivileged(SeedContracts.unpackSeedPayload, {});
      const file = JSON.parse(json) as SeedFile;

      const statements: BatchItem<"sqlite">[] = [
        db.insert(schema.datasetMeta).values({
          id: 1,
          source: file.source,
          name: file.name,
          missingJson: JSON.stringify(file.missing ?? []),
        }),
      ];
      let totalTicks = 0;
      for (const day of file.days) {
        const stats = decodeDayStats(day);
        totalTicks += day.dt.length;
        statements.push(
          db.insert(schema.tradingDays).values({
            date: day.date,
            contract: day.contract,
            startPrice: day.start_price,
            tickCount: day.dt.length,
            totalVol: stats.totalVol,
            open: stats.open,
            high: stats.high,
            low: stats.low,
            close: stats.close,
          }),
          db.insert(schema.dayTicks).values({
            date: day.date,
            payload: JSON.stringify({ dt: day.dt, dp: day.dp, vol: day.vol }),
          }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { seeded: true, dayCount: file.days.length, totalTicks };
    },
  }),

  getDataset: defineAction({
    description:
      "Returns the dataset provenance, per-day summaries (contract, OHLC, tick count, volume) for daily candles, and the list of missing trading days.",
    request: z.object({}),
    response: datasetResponse,
    handler: async (ctx): Promise<z.infer<typeof datasetResponse>> => {
      const db = ctx.db<typeof schema>();
      const [meta] = await db.select().from(schema.datasetMeta).limit(1);
      const days = await db.select().from(schema.tradingDays).orderBy(asc(schema.tradingDays.date));
      return {
        seeded: days.length > 0,
        source: meta?.source ?? "",
        name: meta?.name ?? "",
        days: days.map((d) => ({
          date: d.date,
          contract: d.contract,
          startPrice: d.startPrice,
          tickCount: d.tickCount,
          totalVol: d.totalVol,
          open: d.open,
          high: d.high,
          low: d.low,
          close: d.close,
        })),
        missing: meta ? (JSON.parse(meta.missingJson) as { date: string; reason: string }[]) : [],
        totalTicks: days.reduce((sum, d) => sum + d.tickCount, 0),
      };
    },
  }),

  getDayTicks: defineAction({
    description:
      "Returns one trading day's delta-encoded TX near-month ticks (dt/dp/vol JSON payload) for candle aggregation and tick replay.",
    request: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
    response: dayTicksResponse,
    handler: async (ctx, args): Promise<z.infer<typeof dayTicksResponse>> => {
      const db = ctx.db<typeof schema>();
      const [day] = await db
        .select()
        .from(schema.tradingDays)
        .where(eq(schema.tradingDays.date, args.date))
        .limit(1);
      const [ticks] = await db
        .select()
        .from(schema.dayTicks)
        .where(eq(schema.dayTicks.date, args.date))
        .limit(1);
      if (!day || !ticks) {
        throw new Error(`查無此交易日資料：${args.date}`);
      }
      return {
        date: day.date,
        contract: day.contract,
        startPrice: day.startPrice,
        tickCount: day.tickCount,
        payload: ticks.payload,
      };
    },
  }),
} satisfies ActionsModule;

// Decode one day's delta arrays just far enough to compute its OHLC and
// total volume for the summary row.
function decodeDayStats(day: SeedDay): {
  open: number;
  high: number;
  low: number;
  close: number;
  totalVol: number;
} {
  let price = day.start_price;
  let high = price;
  let low = price;
  let totalVol = 0;
  for (let i = 0; i < day.dp.length; i++) {
    price += day.dp[i] ?? 0;
    if (price > high) high = price;
    if (price < low) low = price;
    totalVol += day.vol[i] ?? 0;
  }
  return { open: day.start_price, high, low, close: price, totalVol };
}

// Referenced so the shared Ctx type stays part of this module's contract.
export type { Ctx };
