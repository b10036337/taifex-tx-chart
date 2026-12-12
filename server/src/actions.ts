// Actions for the TX near-month tick charting terminal.
//
// Loading model (on-demand, three layers — no scheduled sync):
//  1. DB cache: a day already read once is served straight from the DB.
//  2. GitHub cache: b10036337/taifex-tx-chart data/tx/<date>.json (varint
//     base64). The repo is public, so the server fetches the raw file
//     directly without authorization; a 404 genuinely means the day is
//     absent. If the direct fetch fails for another reason (network/5xx),
//     the user's agent is asked — via ctx.agent.spawnTask — to fetch the
//     file through the GitHub connector and hand it back through
//     importGithubDay; reportGithubMiss records a confirmed absence.
//  3. Google Drive: only when GitHub does not have the day, the public
//     TaifexRPT folder's Daily_YYYY_MM_DD.zip is downloaded and parsed;
//     the day lands in the DB cache flagged "pending push to GitHub".
// Failed loads (weekend fake files, corrupt uploads, dates not yet on
// Drive) are cached in load_failures until the user retries explicitly.

import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { SeedContracts } from "@space/privileged";
import * as schema from "./schema";
import { DEFAULT_BACKTEST_PARAMS, runServerBacktest } from "./backtest";

// Public Google Drive folder "TaifexRPT" (root). Year subfolders are found
// by name (e.g. "2026") at load time, so a new year is picked up on its own.
const DRIVE_ROOT_FOLDER_ID = "1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE";
const GITHUB_REPO = "b10036337/taifex-tx-chart";
// A GitHub agent fetch left pending longer than this is treated as stale
// and may be started again.
const GITHUB_PENDING_STALE_MS = 15 * 60_000;

const dateArg = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((d) => d >= "2011-01-01", { message: "日期需在 2011-01-01 之後" })
  .refine(
    (d) => {
      const t = new Date(`${d}T00:00:00Z`);
      return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
    },
    { message: "日期格式不正確" },
  );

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
  origin: z.string(), // "seed" | "github" | "drive"
  pendingPush: z.boolean(),
});

const failureItem = z.object({
  date: z.string(),
  stage: z.string(),
  reason: z.string(),
  attemptedAt: z.string(),
});

const datasetResponse = z.object({
  seeded: z.boolean(),
  source: z.string(),
  name: z.string(),
  days: z.array(daySummary),
  missing: z.array(z.object({ date: z.string(), reason: z.string() })),
  failures: z.array(failureItem),
  pendingPush: z.array(z.string()),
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

const loadResponse = z.object({
  outcome: z.enum(["loaded", "pending", "failed"]),
  via: z.string().nullable(), // "cache" | "github" | "drive" when loaded
  stage: z.string().nullable(), // stage in progress / failed at
  reason: z.string(),
  attemptedAt: z.string().nullable(),
  tickCount: z.number().nullable(),
});

const loadStateResponse = z.object({
  status: z.string(), // "cached" | "github_pending" | "github_miss" | "failed" | "none"
  detail: z.string(),
  updatedAt: z.string().nullable(),
  reason: z.string().nullable(),
  attemptedAt: z.string().nullable(),
});

const cacheStatusResponse = z.object({
  cachedDays: z.number(),
  pendingPush: z.array(
    z.object({ date: z.string(), contract: z.string(), tickCount: z.number() }),
  ),
  failures: z.array(failureItem),
});

const exportResponse = z.object({
  date: z.string(),
  path: z.string(),
  content: z.string(),
  indexContent: z.string(),
});

const okResponse = z.object({ ok: z.literal(true) });

// ---- Trade journal ---------------------------------------------------------
// PnL is computed HERE, never trusted from the client:
//   dirSign = +1 long / −1 short
//   gross_pnl_points = dirSign × (exit − entry) × qty
//   gross_pnl_twd    = gross_pnl_points × point_value (TX default NT$200)
//   fees_twd         = fee_per_side × qty × 2 (entry + exit sides)
//   tax_twd          = (entry_price + exit_price) × point_value × qty × tax_rate
//                      (transaction tax is levied on each side's turnover)
//   net_pnl_twd      = gross_pnl_twd − fees_twd − tax_twd
// Open trades (no exit) keep every PnL field null; the UI derives floating
// PnL from the live / replay-cursor price.

const isoTimeArg = z
  .string()
  .min(16)
  .max(40)
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/, {
    message: "時間需為含時區的 ISO 8601 格式",
  })
  .refine((v) => !Number.isNaN(Date.parse(v)), { message: "時間格式不正確" });

const tradeInput = z
  .object({
    symbol: z.string().trim().min(1).max(10).default("TX"),
    contract: z.string().trim().min(1, { message: "合約不可空白" }).max(12),
    side: z.enum(["long", "short"]),
    qty: z.number().int().min(1).max(1000),
    entryTime: isoTimeArg,
    entryPrice: z.number().positive().max(1_000_000),
    exitTime: isoTimeArg.nullable().optional(),
    exitPrice: z.number().positive().max(1_000_000).nullable().optional(),
    pointValue: z.number().positive().max(100_000).default(200),
    feePerSide: z.number().min(0).max(100_000).default(50),
    taxRate: z.number().min(0).max(0.1).default(0.00002),
    note: z.string().max(500).default(""),
    source: z.enum(["manual", "replay", "backtest"]).default("manual"),
  })
  .refine((v) => (v.exitTime == null) === (v.exitPrice == null), {
    message: "出場時間與出場價格必須同時填寫或同時留空（未平倉）",
  })
  .refine((v) => v.exitTime == null || Date.parse(v.exitTime) >= Date.parse(v.entryTime), {
    message: "出場時間不可早於進場時間",
  });

type TradeInput = z.infer<typeof tradeInput>;

const tradeItem = z.object({
  id: z.number(),
  symbol: z.string(),
  contract: z.string(),
  side: z.enum(["long", "short"]),
  qty: z.number(),
  entryTime: z.string(),
  entryPrice: z.number(),
  exitTime: z.string().nullable(),
  exitPrice: z.number().nullable(),
  pointValue: z.number(),
  feePerSide: z.number(),
  taxRate: z.number(),
  grossPnlPoints: z.number().nullable(),
  grossPnlTwd: z.number().nullable(),
  feesTwd: z.number().nullable(),
  taxTwd: z.number().nullable(),
  netPnlTwd: z.number().nullable(),
  note: z.string(),
  source: z.enum(["manual", "replay", "backtest"]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const tradeListResponse = z.object({ trades: z.array(tradeItem) });
const tradeResponse = z.object({ trade: tradeItem });

const importCsvResponse = z.object({
  imported: z.number(),
  failed: z.number(),
  errors: z.array(z.string()),
});

const ensureBacktestResponse = z.object({
  ran: z.boolean(), // true when this call executed the default backtest
  existing: z.number(), // backtest rows already present (ran=false reason)
  saved: z.number(), // trades written by this call
  dayCount: z.number(),
  candleCount: z.number().nullable(),
  warmupCandles: z.number().nullable(),
  signalCount: z.number().nullable(),
  fromDate: z.string().nullable(),
  toDate: z.string().nullable(),
  period: z.number(),
  multiplier: z.number(),
});

const round2 = (v: number) => Math.round(v * 100) / 100;

function computeTradePnl(t: TradeInput): {
  grossPnlPoints: number | null;
  grossPnlTwd: number | null;
  feesTwd: number | null;
  taxTwd: number | null;
  netPnlTwd: number | null;
} {
  if (t.exitTime == null || t.exitPrice == null) {
    return { grossPnlPoints: null, grossPnlTwd: null, feesTwd: null, taxTwd: null, netPnlTwd: null };
  }
  const dirSign = t.side === "long" ? 1 : -1;
  const grossPnlPoints = dirSign * (t.exitPrice - t.entryPrice) * t.qty;
  const grossPnlTwd = grossPnlPoints * t.pointValue;
  const feesTwd = t.feePerSide * t.qty * 2;
  const taxTwd =
    (t.entryPrice + t.exitPrice) * t.pointValue * t.qty * t.taxRate;
  return {
    grossPnlPoints,
    grossPnlTwd: round2(grossPnlTwd),
    feesTwd: round2(feesTwd),
    taxTwd: round2(taxTwd),
    netPnlTwd: round2(grossPnlTwd - feesTwd - taxTwd),
  };
}

type TradeRow = typeof schema.trades.$inferSelect;

function tradeRowToItem(r: TradeRow): z.infer<typeof tradeItem> {
  return {
    id: r.id,
    symbol: r.symbol,
    contract: r.contract,
    side: r.side,
    qty: r.qty,
    entryTime: r.entryTime,
    entryPrice: r.entryPrice,
    exitTime: r.exitTime,
    exitPrice: r.exitPrice,
    pointValue: r.pointValue,
    feePerSide: r.feePerSide,
    taxRate: r.taxRate,
    grossPnlPoints: r.grossPnlPoints,
    grossPnlTwd: r.grossPnlTwd,
    feesTwd: r.feesTwd,
    taxTwd: r.taxTwd,
    netPnlTwd: r.netPnlTwd,
    note: r.note,
    source: r.source,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

// Minimal RFC-4180 CSV parser: quoted fields, embedded commas/quotes/newlines.
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || (r[0] ?? "").trim() !== "");
}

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
      "Imports the verified TX near-month tick dataset (2026-11-12 to 2026-12-11, 21 trading days) into the database once as the initial cache; later calls are no-ops that report the stored counts.",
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
      const loadedAt = new Date().toISOString();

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
          db.insert(schema.dayCacheMeta).values({
            date: day.date,
            origin: "seed",
            pendingPush: 0,
            loadedAt,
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
      "Returns the cached days (per-day summaries with cache origin and pending-push flags), dataset provenance, the seed's missing-day record, cached load failures, and the dates waiting to be written back to GitHub.",
    request: z.object({}),
    response: datasetResponse,
    handler: async (ctx): Promise<z.infer<typeof datasetResponse>> => {
      const db = ctx.db<typeof schema>();
      const [meta] = await db.select().from(schema.datasetMeta).limit(1);
      const days = await db.select().from(schema.tradingDays).orderBy(asc(schema.tradingDays.date));
      const metas = await db.select().from(schema.dayCacheMeta);
      const metaByDate = new Map(metas.map((m) => [m.date, m]));
      const failures = await db
        .select()
        .from(schema.loadFailures)
        .orderBy(asc(schema.loadFailures.date));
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
          origin: metaByDate.get(d.date)?.origin ?? "seed",
          pendingPush: (metaByDate.get(d.date)?.pendingPush ?? 0) === 1,
        })),
        missing: meta ? (JSON.parse(meta.missingJson) as { date: string; reason: string }[]) : [],
        failures: failures.map((f) => ({
          date: f.date,
          stage: f.stage,
          reason: f.reason,
          attemptedAt: f.attemptedAt,
        })),
        pendingPush: metas.filter((m) => m.pendingPush === 1).map((m) => m.date).sort(),
        totalTicks: days.reduce((sum, d) => sum + d.tickCount, 0),
      };
    },
  }),

  getDayTicks: defineAction({
    description:
      "Returns one cached trading day's delta-encoded TX near-month ticks (dt/dp/vol JSON payload) for candle aggregation and tick replay.",
    request: z.object({ date: dateArg }),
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
        throw new Error(`此日期尚未載入快取：${args.date}`);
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

  loadDay: defineAction({
    description:
      "On-demand load of one trading day: serves the DB cache when present; otherwise fetches the public GitHub data cache raw file directly (404 = absent, proceed to Drive; other failures fall back to an agent task through the GitHub connector, reported back via importGithubDay / reportGithubMiss). Cached failures are returned without re-downloading unless retry=true.",
    request: z.object({ date: dateArg, retry: z.boolean().optional() }),
    response: loadResponse,
    privileged: [SeedContracts.fetchGithubDay, SeedContracts.decodeGithubDayFile],
    handler: async (ctx, args): Promise<z.infer<typeof loadResponse>> => {
      const db = ctx.db<typeof schema>();
      const date = args.date;

      const [cached] = await db
        .select()
        .from(schema.tradingDays)
        .where(eq(schema.tradingDays.date, date))
        .limit(1);
      if (cached) {
        const [meta] = await db
          .select()
          .from(schema.dayCacheMeta)
          .where(eq(schema.dayCacheMeta.date, date))
          .limit(1);
        return {
          outcome: "loaded",
          via: "cache",
          stage: null,
          reason: `已在快取中（來源：${originLabel(meta?.origin ?? "seed")}）`,
          attemptedAt: null,
          tickCount: cached.tickCount,
        };
      }

      if (args.retry) {
        await db.delete(schema.loadFailures).where(eq(schema.loadFailures.date, date));
        await db.delete(schema.loadState).where(eq(schema.loadState.date, date));
      } else {
        const [failure] = await db
          .select()
          .from(schema.loadFailures)
          .where(eq(schema.loadFailures.date, date))
          .limit(1);
        if (failure) {
          return {
            outcome: "failed",
            via: null,
            stage: failure.stage,
            reason: failure.reason,
            attemptedAt: failure.attemptedAt,
            tickCount: null,
          };
        }
      }

      // GitHub layer, step 1: direct fetch of the public raw file.
      const gh = await ctx.executePrivileged(SeedContracts.fetchGithubDay, { date });
      if (gh.found && gh.content) {
        const decoded = await ctx.executePrivileged(SeedContracts.decodeGithubDayFile, {
          content: gh.content,
        });
        if (decoded.ok && decoded.payload && decoded.contract && decoded.startPrice != null) {
          if (decoded.date !== date) {
            return {
              outcome: "failed",
              via: null,
              stage: "github",
              reason: `GitHub 檔案日期 ${decoded.date ?? "?"} 與請求 ${date} 不符`,
              attemptedAt: new Date().toISOString(),
              tickCount: null,
            };
          }
          await insertDay(ctx, {
            date,
            contract: decoded.contract,
            startPrice: decoded.startPrice,
            payload: decoded.payload,
            origin: "github",
            pendingPush: false,
          });
          return {
            outcome: "loaded",
            via: "github",
            stage: null,
            reason: "已從 GitHub 快取讀入",
            attemptedAt: null,
            tickCount: decoded.tickCount,
          };
        }
        // A readable but undecodable file: record it, do not fall through
        // silently — the user should see the real reason. Drive may still
        // have the day, so continue to the agent path only when decode
        // failed for a non-format reason is overkill; treat as failure.
        await recordFailure(ctx, date, "github", decoded.reason);
        return {
          outcome: "failed",
          via: null,
          stage: "github",
          reason: decoded.reason,
          attemptedAt: new Date().toISOString(),
          tickCount: null,
        };
      }

      // Public repo: a 404 means the day file genuinely is not on GitHub —
      // record the miss and let the client proceed straight to Drive.
      if (gh.httpStatus === 404) {
        const detail = "GitHub 資料快取無此日期檔案（公開 repo 直讀 404），改從 Drive 讀取";
        await db
          .insert(schema.loadState)
          .values({ date, status: "github_miss", detail, updatedAt: new Date().toISOString() })
          .onConflictDoUpdate({
            target: schema.loadState.date,
            set: { status: "github_miss", detail, updatedAt: new Date().toISOString() },
          });
        return {
          outcome: "pending",
          via: null,
          stage: "drive",
          reason: detail,
          attemptedAt: new Date().toISOString(),
          tickCount: null,
        };
      }

      // GitHub layer, step 2 (fallback): the direct fetch failed for a
      // non-404 reason, so ask the user's agent to fetch the file through
      // the GitHub connector and hand it back via importGithubDay (or
      // reportGithubMiss when the file is absent).
      const [state] = await db
        .select()
        .from(schema.loadState)
        .where(eq(schema.loadState.date, date))
        .limit(1);
      const now = Date.now();
      if (
        state?.status === "github_pending" &&
        now - new Date(state.updatedAt).getTime() < GITHUB_PENDING_STALE_MS
      ) {
        return {
          outcome: "pending",
          via: null,
          stage: "github",
          reason: state.detail,
          attemptedAt: state.updatedAt,
          tickCount: null,
        };
      }
      if (state?.status === "github_miss") {
        return {
          outcome: "pending",
          via: null,
          stage: "drive",
          reason: state.detail,
          attemptedAt: state.updatedAt,
          tickCount: null,
        };
      }

      const detail = `${gh.note}；已請 Muse 透過 GitHub 連接器讀取 data/tx/${date}.json，完成後會自動存入快取`;
      await db
        .insert(schema.loadState)
        .values({ date, status: "github_pending", detail, updatedAt: new Date().toISOString() })
        .onConflictDoUpdate({
          target: schema.loadState.date,
          set: { status: "github_pending", detail, updatedAt: new Date().toISOString() },
        });
      const spawned = await ctx.agent.spawnTask(
        `請到 GitHub private repo ${GITHUB_REPO} 讀取檔案 data/tx/${date}.json（用 GitHub 連接器的 get_file_contents）。` +
          `若檔案存在：把檔案完整內容透過本看盤介面的 importGithubDay action 存入快取（參數 date="${date}"、content=檔案完整 JSON 文字；檔案太大時可把檔案存到本機路徑後以 {"$file": "<路徑>"} 傳入 content）。` +
          `若檔案不存在（404）：改呼叫 reportGithubMiss action（參數 date="${date}"、reason="GitHub repo 無此日期檔案"）。` +
          `只處理這一個日期，不要讀取或回傳其他資料。`,
        { expectsAction: "importGithubDay", dedupeKey: `github-day-${date}` },
      );
      if (!spawned.ok) {
        await db
          .update(schema.loadState)
          .set({
            status: "github_miss",
            detail: `無法啟動 GitHub 讀取（${spawned.error}），可改從 Drive 直接讀取`,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(schema.loadState.date, date));
        return {
          outcome: "pending",
          via: null,
          stage: "drive",
          reason: "GitHub 讀取無法啟動，可改從 Drive 直接讀取",
          attemptedAt: new Date().toISOString(),
          tickCount: null,
        };
      }
      return {
        outcome: "pending",
        via: null,
        stage: "github",
        reason: detail,
        attemptedAt: new Date().toISOString(),
        tickCount: null,
      };
    },
  }),

  loadDayFromDrive: defineAction({
    description:
      "Loads one trading day straight from the public TaifexRPT Google Drive folder (used when GitHub does not have the day, or the user skips the GitHub step): finds the year folder and Daily_YYYY_MM_DD.zip, parses the TX near-month ticks, caches the day flagged pending-push, and caches failures (fake/corrupt/not-yet-uploaded) until retried.",
    request: z.object({ date: dateArg, retry: z.boolean().optional() }),
    response: loadResponse,
    privileged: [SeedContracts.listDriveFolder, SeedContracts.fetchDriveDay],
    handler: async (ctx, args): Promise<z.infer<typeof loadResponse>> => {
      const db = ctx.db<typeof schema>();
      const date = args.date;

      const [cached] = await db
        .select()
        .from(schema.tradingDays)
        .where(eq(schema.tradingDays.date, date))
        .limit(1);
      if (cached) {
        return {
          outcome: "loaded",
          via: "cache",
          stage: null,
          reason: "已在快取中",
          attemptedAt: null,
          tickCount: cached.tickCount,
        };
      }
      if (args.retry) {
        await db.delete(schema.loadFailures).where(eq(schema.loadFailures.date, date));
      } else {
        const [failure] = await db
          .select()
          .from(schema.loadFailures)
          .where(eq(schema.loadFailures.date, date))
          .limit(1);
        if (failure) {
          return {
            outcome: "failed",
            via: null,
            stage: failure.stage,
            reason: failure.reason,
            attemptedAt: failure.attemptedAt,
            tickCount: null,
          };
        }
      }

      const year = date.slice(0, 4);
      let fileId: string | null = null;
      try {
        const root = await ctx.executePrivileged(SeedContracts.listDriveFolder, {
          folderId: DRIVE_ROOT_FOLDER_ID,
        });
        const folder = root.entries.find((e) => e.name === year);
        if (!folder) {
          const reason = `Drive 上找不到 ${year} 年資料夾`;
          await recordFailure(ctx, date, "drive", reason);
          return failedNow("drive", reason);
        }
        const listing = await ctx.executePrivileged(SeedContracts.listDriveFolder, {
          folderId: folder.id,
        });
        const want = `Daily_${date.replaceAll("-", "_")}.zip`;
        fileId = listing.entries.find((e) => e.name === want)?.id ?? null;
      } catch (e) {
        const reason = `Drive 資料夾清單讀取失敗：${e instanceof Error ? e.message : String(e)}`;
        await recordFailure(ctx, date, "drive", reason);
        return failedNow("drive", reason);
      }
      if (!fileId) {
        const reason =
          "Drive 上尚無此日期檔案（可能為非交易日，或來源尚未上傳；期交所檔案通常於交易日隔天上午上傳）";
        await recordFailure(ctx, date, "drive", reason);
        return failedNow("drive", reason);
      }

      const res = await ctx.executePrivileged(SeedContracts.fetchDriveDay, { fileId });
      if (res.outcome !== "imported" || !res.payload || !res.contract || res.startPrice == null) {
        const reason =
          res.outcome === "fake"
            ? `非交易日：${res.reason}（週末／假日期交所無資料，Drive 上為 404 假檔）`
            : res.reason || "Drive 檔案解析失敗";
        await recordFailure(ctx, date, "drive", reason);
        return failedNow("drive", reason);
      }
      const parsed = JSON.parse(res.payload) as { dt: number[]; dp: number[]; vol: number[] };
      await insertDay(ctx, {
        date,
        contract: res.contract,
        startPrice: res.startPrice,
        payload: res.payload,
        origin: "drive",
        pendingPush: true,
      });
      return {
        outcome: "loaded",
        via: "drive",
        stage: null,
        reason: "已從 Drive 下載解析並存入快取（待寫回 GitHub）",
        attemptedAt: null,
        tickCount: parsed.dt.length,
      };
    },
  }),

  importGithubDay: defineAction({
    description:
      "Stores one day file fetched from the GitHub data cache (data/tx/<date>.json content, JSON text or base64) into the DB cache with origin=github. Called by the agent task that loadDay spawns, after it reads the file through the GitHub connector.",
    request: z.object({ date: dateArg, content: z.string().min(1) }),
    response: loadResponse,
    privileged: [SeedContracts.decodeGithubDayFile],
    handler: async (ctx, args): Promise<z.infer<typeof loadResponse>> => {
      const decoded = await ctx.executePrivileged(SeedContracts.decodeGithubDayFile, {
        content: args.content,
      });
      if (!decoded.ok || !decoded.payload || !decoded.contract || decoded.startPrice == null) {
        throw new Error(`GitHub 檔案匯入失敗：${decoded.reason}`);
      }
      if (decoded.date !== args.date) {
        throw new Error(`GitHub 檔案日期 ${decoded.date ?? "?"} 與請求 ${args.date} 不符`);
      }
      await insertDay(ctx, {
        date: args.date,
        contract: decoded.contract,
        startPrice: decoded.startPrice,
        payload: decoded.payload,
        origin: "github",
        pendingPush: false,
      });
      return {
        outcome: "loaded",
        via: "github",
        stage: null,
        reason: "已從 GitHub 快取讀入",
        attemptedAt: null,
        tickCount: decoded.tickCount,
      };
    },
  }),

  reportGithubMiss: defineAction({
    description:
      "Records that the GitHub data cache has no file for a date (confirmed through the GitHub connector), so the loader proceeds to the Drive step instead of waiting.",
    request: z.object({ date: dateArg, reason: z.string().min(1).max(500) }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      await db
        .insert(schema.loadState)
        .values({
          date: args.date,
          status: "github_miss",
          detail: args.reason,
          updatedAt: new Date().toISOString(),
        })
        .onConflictDoUpdate({
          target: schema.loadState.date,
          set: {
            status: "github_miss",
            detail: args.reason,
            updatedAt: new Date().toISOString(),
          },
        });
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  getLoadState: defineAction({
    description:
      "Returns one date's current load state (cached / github_pending / github_miss / failed / none) so the UI can poll while a GitHub agent fetch is in flight.",
    request: z.object({ date: dateArg }),
    response: loadStateResponse,
    handler: async (ctx, args): Promise<z.infer<typeof loadStateResponse>> => {
      const db = ctx.db<typeof schema>();
      const [day] = await db
        .select()
        .from(schema.tradingDays)
        .where(eq(schema.tradingDays.date, args.date))
        .limit(1);
      if (day) {
        return { status: "cached", detail: "已載入快取", updatedAt: null, reason: null, attemptedAt: null };
      }
      const [failure] = await db
        .select()
        .from(schema.loadFailures)
        .where(eq(schema.loadFailures.date, args.date))
        .limit(1);
      if (failure) {
        return {
          status: "failed",
          detail: failure.reason,
          updatedAt: failure.attemptedAt,
          reason: failure.reason,
          attemptedAt: failure.attemptedAt,
        };
      }
      const [state] = await db
        .select()
        .from(schema.loadState)
        .where(eq(schema.loadState.date, args.date))
        .limit(1);
      if (state) {
        return {
          status: state.status,
          detail: state.detail,
          updatedAt: state.updatedAt,
          reason: null,
          attemptedAt: null,
        };
      }
      return { status: "none", detail: "", updatedAt: null, reason: null, attemptedAt: null };
    },
  }),

  getCacheStatus: defineAction({
    description:
      "Returns the cache overview for the data panel: cached day count, the pending-push list (days loaded from Drive not yet on GitHub), and cached load failures.",
    request: z.object({}),
    response: cacheStatusResponse,
    handler: async (ctx): Promise<z.infer<typeof cacheStatusResponse>> => {
      const db = ctx.db<typeof schema>();
      const days = await db.select().from(schema.tradingDays);
      const metas = await db.select().from(schema.dayCacheMeta);
      const dayByDate = new Map(days.map((d) => [d.date, d]));
      const failures = await db
        .select()
        .from(schema.loadFailures)
        .orderBy(asc(schema.loadFailures.date));
      return {
        cachedDays: days.length,
        pendingPush: metas
          .filter((m) => m.pendingPush === 1)
          .map((m) => ({
            date: m.date,
            contract: dayByDate.get(m.date)?.contract ?? "",
            tickCount: dayByDate.get(m.date)?.tickCount ?? 0,
          }))
          .sort((a, b) => a.date.localeCompare(b.date)),
        failures: failures.map((f) => ({
          date: f.date,
          stage: f.stage,
          reason: f.reason,
          attemptedAt: f.attemptedAt,
        })),
      };
    },
  }),

  exportPendingDay: defineAction({
    description:
      "Builds the GitHub write-back files for one pending-push day: the data/tx/<date>.json content (varint base64, same format as the repo) and the updated data/index.json content including every cached day. The artifact cannot push to the private repo itself; the user approves and Muse performs the push.",
    request: z.object({ date: dateArg }),
    response: exportResponse,
    privileged: [SeedContracts.encodeGithubDayFile],
    handler: async (ctx, args): Promise<z.infer<typeof exportResponse>> => {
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
      if (!day || !ticks) throw new Error(`此日期尚未載入快取：${args.date}`);
      const encoded = await ctx.executePrivileged(SeedContracts.encodeGithubDayFile, {
        date: day.date,
        contract: day.contract,
        startPrice: day.startPrice,
        payload: ticks.payload,
      });
      const days = await db.select().from(schema.tradingDays).orderBy(asc(schema.tradingDays.date));
      const [meta] = await db.select().from(schema.datasetMeta).limit(1);
      const index = {
        symbol: "TX",
        name: "台指期近月",
        format:
          "per-day JSON; data is base64 of varint stream per tick: dt seconds since previous tick (first tick: seconds since previous calendar day 15:00), dp zigzag price change (first: from start_price), vol contracts",
        days: days.map((d) => ({
          date: d.date,
          contract: d.contract,
          tick_count: d.tickCount,
          path: `data/tx/${d.date}.json`,
        })),
        missing: meta
          ? (JSON.parse(meta.missingJson) as { date: string; reason: string }[])
          : [],
      };
      return {
        date: day.date,
        path: `data/tx/${day.date}.json`,
        content: encoded.content,
        indexContent: JSON.stringify(index, null, 1),
      };
    },
  }),

  markPushed: defineAction({
    description:
      "Clears a day's pending-push flag after the user confirms its file has been pushed to the GitHub repo (the push itself is performed by Muse with the user's approval, not by the artifact).",
    request: z.object({ date: dateArg }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.dayCacheMeta)
        .set({ pendingPush: 0 })
        .where(eq(schema.dayCacheMeta.date, args.date));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  deleteCachedDay: defineAction({
    description:
      "Removes one day from the local DB cache (GitHub and Drive copies are untouched), so the next selection re-runs the on-demand load chain. Used for cache repair and testing.",
    request: z.object({ date: dateArg }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      await db.batch([
        db.delete(schema.tradingDays).where(eq(schema.tradingDays.date, args.date)),
        db.delete(schema.dayTicks).where(eq(schema.dayTicks.date, args.date)),
        db.delete(schema.dayCacheMeta).where(eq(schema.dayCacheMeta.date, args.date)),
        db.delete(schema.loadState).where(eq(schema.loadState.date, args.date)),
      ]);
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  listTrades: defineAction({
    description:
      "Returns every trade-journal row ordered by entry time, with the server-computed PnL breakdown (null PnL fields while a trade is open). This is the record set the future backtest will read and write (source=backtest).",
    request: z.object({}),
    response: tradeListResponse,
    handler: async (ctx): Promise<z.infer<typeof tradeListResponse>> => {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.trades)
        .orderBy(asc(schema.trades.entryTime), asc(schema.trades.id));
      return { trades: rows.map(tradeRowToItem) };
    },
  }),

  createTrade: defineAction({
    description:
      "Creates one trade-journal row; PnL (gross points/TWD, fees, futures transaction tax, net) is computed server-side from entry/exit, qty, point value, fee per side and tax rate. Omit exitTime/exitPrice for an open trade.",
    request: tradeInput,
    response: tradeResponse,
    handler: async (ctx, args): Promise<z.infer<typeof tradeResponse>> => {
      const db = ctx.db<typeof schema>();
      const pnl = computeTradePnl(args);
      const now = new Date().toISOString();
      const [row] = await db
        .insert(schema.trades)
        .values({
          symbol: args.symbol,
          contract: args.contract,
          side: args.side,
          qty: args.qty,
          entryTime: args.entryTime,
          entryPrice: args.entryPrice,
          exitTime: args.exitTime ?? null,
          exitPrice: args.exitPrice ?? null,
          pointValue: args.pointValue,
          feePerSide: args.feePerSide,
          taxRate: args.taxRate,
          ...pnl,
          note: args.note,
          source: args.source,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!row) throw new Error("交易紀錄建立失敗");
      ctx.invalidateQueries();
      return { trade: tradeRowToItem(row) };
    },
  }),

  updateTrade: defineAction({
    description:
      "Replaces one trade-journal row's editable fields (including closing an open trade by setting exitTime/exitPrice) and recomputes its PnL server-side.",
    request: tradeInput.extend({ id: z.number().int().positive() }),
    response: tradeResponse,
    handler: async (ctx, args): Promise<z.infer<typeof tradeResponse>> => {
      const db = ctx.db<typeof schema>();
      const pnl = computeTradePnl(args);
      const [row] = await db
        .update(schema.trades)
        .set({
          symbol: args.symbol,
          contract: args.contract,
          side: args.side,
          qty: args.qty,
          entryTime: args.entryTime,
          entryPrice: args.entryPrice,
          exitTime: args.exitTime ?? null,
          exitPrice: args.exitPrice ?? null,
          pointValue: args.pointValue,
          feePerSide: args.feePerSide,
          taxRate: args.taxRate,
          ...pnl,
          note: args.note,
          source: args.source,
          updatedAt: new Date().toISOString(),
        })
        .where(eq(schema.trades.id, args.id))
        .returning();
      if (!row) throw new Error(`找不到交易紀錄 #${args.id}`);
      ctx.invalidateQueries();
      return { trade: tradeRowToItem(row) };
    },
  }),

  deleteTrade: defineAction({
    description: "Deletes one trade-journal row by id.",
    request: z.object({ id: z.number().int().positive() }),
    response: okResponse,
    handler: async (ctx, args): Promise<z.infer<typeof okResponse>> => {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.trades).where(eq(schema.trades.id, args.id));
      ctx.invalidateQueries();
      return { ok: true as const };
    },
  }),

  saveBacktestTrades: defineAction({
    description:
      "Replaces ALL previous backtest trades (source=backtest) with a fresh Swing-signal backtest result set; manual and replay rows are untouched. Each trade's PnL is recomputed server-side with the same formula as manual trades. An empty trades array simply clears the previous backtest rows.",
    request: z.object({ trades: z.array(tradeInput).max(5000) }),
    response: z.object({ saved: z.number(), cleared: z.number() }),
    handler: async (
      ctx,
      args,
    ): Promise<{ saved: number; cleared: number }> => {
      const db = ctx.db<typeof schema>();
      const existing = await db
        .select({ id: schema.trades.id })
        .from(schema.trades)
        .where(eq(schema.trades.source, "backtest"));
      const now = new Date().toISOString();
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.trades).where(eq(schema.trades.source, "backtest")),
      ];
      for (const t of args.trades) {
        statements.push(
          db.insert(schema.trades).values({
            symbol: t.symbol,
            contract: t.contract,
            side: t.side,
            qty: t.qty,
            entryTime: t.entryTime,
            entryPrice: t.entryPrice,
            exitTime: t.exitTime ?? null,
            exitPrice: t.exitPrice ?? null,
            pointValue: t.pointValue,
            feePerSide: t.feePerSide,
            taxRate: t.taxRate,
            ...computeTradePnl(t),
            note: t.note,
            source: "backtest",
            createdAt: now,
            updatedAt: now,
          }),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      ctx.invalidateQueries();
      return { saved: args.trades.length, cleared: existing.length };
    },
  }),

  ensureDefaultBacktest: defineAction({
    description:
      "Runs the default Swing-signal backtest (5K / 全盤 / all cached days / Period 20 × Multiplier 3.5 / 1 口 / 滑價 1 點 / 每日收盤平倉） on the server and writes the trades to the journal (source=backtest), but ONLY when the journal has no backtest rows yet; otherwise it is a no-op reporting the existing count. This replaces the old browser-side auto-run, which never completed in production and left the journal empty.",
    request: z.object({}),
    response: ensureBacktestResponse,
    handler: async (ctx): Promise<z.infer<typeof ensureBacktestResponse>> => {
      const db = ctx.db<typeof schema>();
      const params = DEFAULT_BACKTEST_PARAMS;
      const base = { period: params.period, multiplier: params.multiplier };
      const existing = await db
        .select({ id: schema.trades.id })
        .from(schema.trades)
        .where(eq(schema.trades.source, "backtest"));
      if (existing.length > 0) {
        return {
          ran: false,
          existing: existing.length,
          saved: 0,
          dayCount: 0,
          candleCount: null,
          warmupCandles: null,
          signalCount: null,
          fromDate: null,
          toDate: null,
          ...base,
        };
      }
      const days = await db
        .select()
        .from(schema.tradingDays)
        .orderBy(asc(schema.tradingDays.date));
      if (days.length === 0) {
        return {
          ran: false,
          existing: 0,
          saved: 0,
          dayCount: 0,
          candleCount: null,
          warmupCandles: null,
          signalCount: null,
          fromDate: null,
          toDate: null,
          ...base,
        };
      }
      const tickRows = await db.select().from(schema.dayTicks);
      const payloadByDate = new Map(tickRows.map((r) => [r.date, r.payload]));
      const inputs = days
        .map((d) => {
          const payload = payloadByDate.get(d.date);
          return payload
            ? { date: d.date, contract: d.contract, startPrice: d.startPrice, payload }
            : null;
        })
        .filter((x): x is NonNullable<typeof x> => x != null);
      const result = runServerBacktest(inputs, params);
      const now = new Date().toISOString();
      if (result.trades.length > 0) {
        const statements: BatchItem<"sqlite">[] = result.trades.map((t) => {
          const input: TradeInput = {
            symbol: "TX",
            contract: t.contract,
            side: t.side,
            qty: t.qty,
            entryTime: t.entryTime,
            entryPrice: t.entryPrice,
            exitTime: t.exitTime,
            exitPrice: t.exitPrice,
            pointValue: params.pointValue,
            feePerSide: params.feePerSide,
            taxRate: params.taxRate,
            note: t.note.slice(0, 500),
            source: "backtest",
          };
          return db.insert(schema.trades).values({
            symbol: input.symbol,
            contract: input.contract,
            side: input.side,
            qty: input.qty,
            entryTime: input.entryTime,
            entryPrice: input.entryPrice,
            exitTime: input.exitTime,
            exitPrice: input.exitPrice,
            pointValue: input.pointValue,
            feePerSide: input.feePerSide,
            taxRate: input.taxRate,
            ...computeTradePnl(input),
            note: input.note,
            source: "backtest",
            createdAt: now,
            updatedAt: now,
          });
        });
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      ctx.invalidateQueries();
      return {
        ran: true,
        existing: 0,
        saved: result.trades.length,
        dayCount: inputs.length,
        candleCount: result.candleCount,
        warmupCandles: result.warmupCandles,
        signalCount: result.signalCount,
        fromDate: inputs[0]?.date ?? null,
        toDate: inputs[inputs.length - 1]?.date ?? null,
        ...base,
      };
    },
  }),

  importTradesCsv: defineAction({
    description:
      "Imports trade-journal rows from CSV text in the export format (header row required). Each row is validated and its PnL recomputed server-side; returns how many rows were imported and how many failed, with per-row error messages. Imported rows get new ids.",
    request: z.object({ csv: z.string().min(1).max(2_000_000) }),
    response: importCsvResponse,
    handler: async (ctx, args): Promise<z.infer<typeof importCsvResponse>> => {
      const db = ctx.db<typeof schema>();
      const rows = parseCsv(args.csv);
      const header = (rows[0] ?? []).map((h) => h.trim());
      const col = (name: string) => header.indexOf(name);
      const required = ["contract", "side", "qty", "entry_time", "entry_price"];
      for (const name of required) {
        if (col(name) < 0) {
          return { imported: 0, failed: 0, errors: [`CSV 缺少必要欄位：${name}（需與匯出格式相同的表頭）`] };
        }
      }
      const get = (r: string[], name: string): string => {
        const i = col(name);
        return i >= 0 ? (r[i] ?? "").trim() : "";
      };
      const num = (r: string[], name: string): number | undefined => {
        const v = get(r, name);
        if (v === "") return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };
      let imported = 0;
      let failed = 0;
      const errors: string[] = [];
      const now = new Date().toISOString();
      const statements: BatchItem<"sqlite">[] = [];
      for (let ri = 1; ri < rows.length; ri++) {
        const r = rows[ri] ?? [];
        const lineNo = ri + 1;
        const exitTime = get(r, "exit_time");
        const exitPrice = num(r, "exit_price");
        const candidate = {
          symbol: get(r, "symbol") || "TX",
          contract: get(r, "contract"),
          side: get(r, "side"),
          qty: num(r, "qty"),
          entryTime: get(r, "entry_time"),
          entryPrice: num(r, "entry_price"),
          exitTime: exitTime === "" ? null : exitTime,
          exitPrice: exitPrice ?? null,
          pointValue: num(r, "point_value") ?? 200,
          feePerSide: num(r, "fee_per_side") ?? 50,
          taxRate: num(r, "tax_rate") ?? 0.00002,
          note: get(r, "note"),
          source: ["manual", "replay", "backtest"].includes(get(r, "source"))
            ? get(r, "source")
            : "manual",
        };
        const parsed = tradeInput.safeParse(candidate);
        if (!parsed.success) {
          failed++;
          if (errors.length < 20) {
            const issue = parsed.error.issues[0];
            errors.push(`第 ${lineNo} 行：${issue ? `${issue.path.join(".")} ${issue.message}` : "格式不正確"}`);
          }
          continue;
        }
        const t = parsed.data;
        statements.push(
          db.insert(schema.trades).values({
            symbol: t.symbol,
            contract: t.contract,
            side: t.side,
            qty: t.qty,
            entryTime: t.entryTime,
            entryPrice: t.entryPrice,
            exitTime: t.exitTime ?? null,
            exitPrice: t.exitPrice ?? null,
            pointValue: t.pointValue,
            feePerSide: t.feePerSide,
            taxRate: t.taxRate,
            ...computeTradePnl(t),
            note: t.note,
            source: t.source,
            createdAt: now,
            updatedAt: now,
          }),
        );
        imported++;
      }
      if (statements.length > 0) {
        const [first, ...rest] = statements;
        if (first) await db.batch([first, ...rest]);
      }
      if (imported > 0) ctx.invalidateQueries();
      return { imported, failed, errors };
    },
  }),
} satisfies ActionsModule;

// Inserts one fully parsed day into the cache (summary + ticks + provenance)
// and clears any failure/state rows for it. Never overwrites an existing
// cached day.
async function insertDay(
  ctx: Ctx,
  args: {
    date: string;
    contract: string;
    startPrice: number;
    payload: string;
    origin: "github" | "drive";
    pendingPush: boolean;
  },
) {
  const db = ctx.db<typeof schema>();
  const [existing] = await db
    .select()
    .from(schema.tradingDays)
    .where(eq(schema.tradingDays.date, args.date))
    .limit(1);
  if (existing) return;
  const parsed = JSON.parse(args.payload) as { dt: number[]; dp: number[]; vol: number[] };
  const stats = decodeDayStats({
    date: args.date,
    contract: args.contract,
    start_price: args.startPrice,
    dt: parsed.dt,
    dp: parsed.dp,
    vol: parsed.vol,
  });
  await db.batch([
    db.insert(schema.tradingDays).values({
      date: args.date,
      contract: args.contract,
      startPrice: args.startPrice,
      tickCount: parsed.dt.length,
      totalVol: stats.totalVol,
      open: stats.open,
      high: stats.high,
      low: stats.low,
      close: stats.close,
    }),
    db.insert(schema.dayTicks).values({ date: args.date, payload: args.payload }),
    db.insert(schema.dayCacheMeta).values({
      date: args.date,
      origin: args.origin,
      pendingPush: args.pendingPush ? 1 : 0,
      loadedAt: new Date().toISOString(),
    }),
    db.delete(schema.loadFailures).where(eq(schema.loadFailures.date, args.date)),
    db.delete(schema.loadState).where(eq(schema.loadState.date, args.date)),
  ]);
  ctx.invalidateQueries();
}

async function recordFailure(ctx: Ctx, date: string, stage: string, reason: string) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.loadFailures)
    .values({ date, stage, reason, attemptedAt: new Date().toISOString() })
    .onConflictDoUpdate({
      target: schema.loadFailures.date,
      set: { stage, reason, attemptedAt: new Date().toISOString() },
    });
  await db.delete(schema.loadState).where(eq(schema.loadState.date, date));
}

function failedNow(stage: string, reason: string): z.infer<typeof loadResponse> {
  return {
    outcome: "failed",
    via: null,
    stage,
    reason,
    attemptedAt: new Date().toISOString(),
    tickCount: null,
  };
}

function originLabel(origin: string): string {
  return origin === "github" ? "GitHub 快取" : origin === "drive" ? "Drive" : "初始資料集";
}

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
