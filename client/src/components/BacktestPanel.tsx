// Swing-signal backtest REPORT panel. The parameter/execute settings block
// was removed at the user's request: the default backtest runs automatically
// (server-side via ensureDefaultBacktest) when the journal has no backtest
// rows, and this panel only displays the resulting report (headline stats,
// long/short split, daily PnL, equity curve, parameter snapshot), rebuilt
// from the stored journal rows on reload. The browser-side engine in
// lib/backtest.ts remains only as the auto-run fallback path.

import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "../api";
import {
  backtestTradePnl,
  runBacktest,
  type BacktestParams,
  type BacktestTrade,
} from "../lib/backtest";
import {
  decodeTicks,
  fmtPrice,
  fmtSigned,
  type Timeframe,
} from "../lib/market";

const MONO = "font-[ui-monospace,SFMono-Regular,Consolas,monospace] tabular-nums";
const pnlColor = (v: number) =>
  v > 0 ? "text-[#e8452c]" : v < 0 ? "text-[#1faa6b]" : "text-[var(--dim)]";
const fmtTwd = (v: number) => `${fmtSigned(Math.round(v * 100) / 100)} 元`;

export interface DayOption {
  date: string;
  contract: string;
}

interface ReportTrade extends BacktestTrade {
  netTwd: number;
  grossPoints: number;
}

type JournalTrade = ApiResponse<typeof api, "listTrades">["trades"][number];

interface Report {
  params: BacktestParams;
  fromDate: string;
  toDate: string;
  dayCount: number;
  candleCount: number | null;
  warmupCandles: number | null;
  signalCount: number | null;
  restored?: boolean; // rebuilt from stored journal rows (page reload)
  trades: ReportTrade[];
  totalNet: number;
  winRate: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  profitFactor: number | null;
  maxDd: number;
  maxDdPct: number | null;
  maxConsecLoss: number;
  avgHoldMinutes: number | null;
  longStats: { count: number; net: number; winRate: number | null };
  shortStats: { count: number; net: number; winRate: number | null };
  daily: { date: string; count: number; net: number }[];
  curve: number[];
  contractChanges: { date: string; from: string; to: string }[];
  missingInRange: { date: string; reason: string }[];
  savedCount: number;
  clearedCount: number;
}

type ReportStats = Pick<
  Report,
  | "totalNet"
  | "winRate"
  | "avgWin"
  | "avgLoss"
  | "profitFactor"
  | "maxDd"
  | "maxDdPct"
  | "maxConsecLoss"
  | "avgHoldMinutes"
  | "longStats"
  | "shortStats"
  | "daily"
  | "curve"
>;

function statsFor(trades: ReportTrade[]): ReportStats {
  const nets = trades.map((t) => t.netTwd);
  const totalNet = nets.reduce((s, v) => s + v, 0);
  const wins = nets.filter((v) => v > 0);
  const losses = nets.filter((v) => v < 0);
  const grossWin = wins.reduce((s, v) => s + v, 0);
  const grossLoss = losses.reduce((s, v) => s + v, 0);
  const curve: number[] = [0];
  for (const v of nets) curve.push((curve[curve.length - 1] ?? 0) + v);
  let peak = 0;
  let maxDd = 0;
  let maxDdPct: number | null = null;
  for (const v of curve) {
    if (v > peak) peak = v;
    const dd = peak - v;
    if (dd > maxDd) {
      maxDd = dd;
      maxDdPct = peak > 0 ? (dd / peak) * 100 : null;
    }
  }
  let run = 0;
  let maxConsecLoss = 0;
  for (const v of nets) {
    run = v < 0 ? run + 1 : 0;
    if (run > maxConsecLoss) maxConsecLoss = run;
  }
  const sideStats = (side: "long" | "short") => {
    const ts = trades.filter((t) => t.side === side);
    const w = ts.filter((t) => t.netTwd > 0).length;
    return {
      count: ts.length,
      net: ts.reduce((s, t) => s + t.netTwd, 0),
      winRate: ts.length > 0 ? (w / ts.length) * 100 : null,
    };
  };
  const dailyMap = new Map<string, { count: number; net: number }>();
  for (const t of trades) {
    const d = t.exitTime.slice(0, 10);
    const cur = dailyMap.get(d) ?? { count: 0, net: 0 };
    cur.count++;
    cur.net += t.netTwd;
    dailyMap.set(d, cur);
  }
  return {
    totalNet,
    winRate: trades.length > 0 ? (wins.length / trades.length) * 100 : null,
    avgWin: wins.length > 0 ? grossWin / wins.length : null,
    avgLoss: losses.length > 0 ? grossLoss / losses.length : null,
    profitFactor:
      grossLoss < 0 ? grossWin / Math.abs(grossLoss) : wins.length > 0 ? Infinity : null,
    maxDd,
    maxDdPct,
    maxConsecLoss,
    avgHoldMinutes:
      trades.length > 0
        ? trades.reduce((s, t) => s + t.holdMinutes, 0) / trades.length
        : null,
    longStats: sideStats("long"),
    shortStats: sideStats("short"),
    daily: [...dailyMap.entries()]
      .map(([date, v]) => ({ date, count: v.count, net: v.net }))
      .sort((a, b) => a.date.localeCompare(b.date)),
    curve,
  };
}

function buildReport(
  params: BacktestParams,
  fromDate: string,
  toDate: string,
  dayCount: number,
  result: ReturnType<typeof runBacktest>,
  missingInRange: { date: string; reason: string }[],
  savedCount: number,
  clearedCount: number,
): Report {
  const trades: ReportTrade[] = result.trades.map((t) => {
    const pnl = backtestTradePnl(t, params);
    return { ...t, netTwd: pnl.netTwd, grossPoints: pnl.grossPoints };
  });
  return {
    params,
    fromDate,
    toDate,
    dayCount,
    candleCount: result.candleCount,
    warmupCandles: result.warmupCandles,
    signalCount: result.signalCount,
    trades,
    ...statsFor(trades),
    contractChanges: result.contractChanges,
    missingInRange,
    savedCount,
    clearedCount,
  };
}

// ---- Last-run metadata (localStorage) --------------------------------------
// The journal rows carry every money field, but not the run's candle/signal
// counts or the full parameter set. Each finished run stores a small meta
// snapshot here so a page reload can rebuild the exact same report from the
// stored trades without re-running (and without overwriting anything).

const LAST_RUN_KEY = "tx-backtest-last-run-v1";

interface LastRunMeta {
  params: BacktestParams;
  fromDate: string;
  toDate: string;
  dayCount: number;
  candleCount: number;
  warmupCandles: number;
  signalCount: number;
  savedCount: number;
  tradeCount: number;
}

function loadLastRunMeta(): LastRunMeta | null {
  try {
    const raw = localStorage.getItem(LAST_RUN_KEY);
    if (!raw) return null;
    const m = JSON.parse(raw) as LastRunMeta;
    return m && m.params && typeof m.tradeCount === "number" ? m : null;
  } catch {
    return null;
  }
}

const EXIT_REASONS = ["反向訊號", "停損", "停利", "每日收盤平倉", "回測結束平倉"] as const;

// Rebuild a report from the journal's stored backtest rows (used on page
// load when a previous run's results are already in the journal, so the
// report is visible immediately with no button press and no re-run).
function buildReportFromStored(
  stored: JournalTrade[],
  days: DayOption[],
  missing: { date: string; reason: string }[],
  metaRaw: LastRunMeta | null,
): Report | null {
  const trades: ReportTrade[] = [];
  for (const t of stored) {
    if (t.exitTime == null || t.exitPrice == null) continue;
    const exitTime = t.exitTime;
    const exitPrice = t.exitPrice;
    const reason =
      EXIT_REASONS.find((r) => t.note.includes(`出場：${r}`)) ?? "反向訊號";
    const pnl = backtestTradePnl(
      {
        contract: t.contract,
        side: t.side,
        qty: t.qty,
        entryTime: t.entryTime,
        entryPrice: t.entryPrice,
        exitTime,
        exitPrice,
        exitReason: reason,
        note: t.note,
        holdMinutes: 0,
      },
      { pointValue: t.pointValue, feePerSide: t.feePerSide, taxRate: t.taxRate },
    );
    trades.push({
      contract: t.contract,
      side: t.side,
      qty: t.qty,
      entryTime: t.entryTime,
      entryPrice: t.entryPrice,
      exitTime,
      exitPrice,
      exitReason: reason,
      note: t.note,
      holdMinutes:
        Math.round(((Date.parse(exitTime) - Date.parse(t.entryTime)) / 60000) * 10) / 10,
      netTwd: t.netPnlTwd ?? pnl.netTwd,
      grossPoints: t.grossPnlPoints ?? pnl.grossPoints,
    });
  }
  const first = trades[0];
  if (!first) return null;
  // The meta snapshot is only trusted when it describes exactly these rows.
  const meta = metaRaw && metaRaw.tradeCount === trades.length ? metaRaw : null;
  const firstRow = stored[0];
  const params: BacktestParams = meta
    ? meta.params
    : {
        tf: "5",
        mode: "all",
        period: 20,
        multiplier: 3.5,
        qty: first.qty,
        slippage: 1,
        pointValue: firstRow?.pointValue ?? 200,
        feePerSide: firstRow?.feePerSide ?? 50,
        taxRate: firstRow?.taxRate ?? 0.00002,
        eodClose: true,
        stopLoss: 0,
        takeProfit: 0,
      };
  const fromDate = meta?.fromDate ?? days[0]?.date ?? first.entryTime.slice(0, 10);
  const toDate =
    meta?.toDate ?? days[days.length - 1]?.date ?? first.exitTime.slice(0, 10);
  const contractChanges: { date: string; from: string; to: string }[] = [];
  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1];
    const cur = days[i];
    if (prev && cur && prev.contract !== cur.contract) {
      contractChanges.push({ date: cur.date, from: prev.contract, to: cur.contract });
    }
  }
  return {
    params,
    fromDate,
    toDate,
    dayCount: meta?.dayCount ?? days.length,
    candleCount: meta?.candleCount ?? null,
    warmupCandles: meta?.warmupCandles ?? null,
    signalCount: meta?.signalCount ?? null,
    restored: true,
    trades,
    ...statsFor(trades),
    contractChanges,
    missingInRange: missing.filter((m) => m.date >= fromDate && m.date <= toDate),
    savedCount: trades.length,
    clearedCount: 0,
  };
}

export function BacktestPanel({
  days,
  missing,
  storedTrades,
  tradesReady,
}: {
  days: DayOption[];
  missing: { date: string; reason: string }[];
  storedTrades: JournalTrade[];
  tradesReady: boolean;
}) {
  const queryClient = useQueryClient();

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; label: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  // Auto-run-on-load status. The previous implementation ran the whole
  // backtest in the browser (21 sequential day downloads + decode) and
  // failed SILENTLY in production — the journal just stayed empty. Now the
  // default run executes server-side via ensureDefaultBacktest (one call),
  // its phase is shown here, and any failure surfaces with a retry button
  // instead of being swallowed.
  const [autoPhase, setAutoPhase] = useState<"server" | "client" | null>(null);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [autoRetryTick, setAutoRetryTick] = useState(0);

  const storedBacktest = useMemo(
    () => storedTrades.filter((t) => t.source === "backtest"),
    [storedTrades],
  );

  // Report rebuilt from the journal's stored backtest rows: after a page
  // reload the last run's report is visible immediately, with no re-run.
  const derivedReport = useMemo(() => {
    if (report || storedBacktest.length === 0) return null;
    return buildReportFromStored(storedBacktest, days, missing, loadLastRunMeta());
  }, [report, storedBacktest, days, missing]);
  const shownReport = report ?? derivedReport;

  const execute = async (params: BacktestParams, range: DayOption[]) => {
    if (range.length === 0 || running) return;
    setRunning(true);
    setError(null);
    setReport(null);
    try {
      // Load the range day by day so the progress bar moves and the UI
      // thread breathes between days (each day is ~100k ticks).
      const inputs = [];
      for (let i = 0; i < range.length; i++) {
        const d = range[i];
        if (!d) continue;
        setProgress({ done: i, total: range.length, label: `載入 ${d.date} TICK 資料` });
        const res = await api.getDayTicks({ date: d.date });
        inputs.push({ date: d.date, contract: d.contract, ticks: decodeTicks(res.startPrice, res.payload) });
        setProgress({ done: i + 1, total: range.length, label: `已載入 ${d.date}` });
        await new Promise((r) => setTimeout(r, 0));
      }
      setProgress({ done: range.length, total: range.length, label: "計算 Swing 訊號與 TICK 進出場…" });
      await new Promise((r) => setTimeout(r, 30));
      const result = runBacktest(inputs, params);
      setProgress({ done: range.length, total: range.length, label: "寫入流水帳（取代上一輪回測紀錄）…" });
      const saved = await api.saveBacktestTrades({
        trades: result.trades.map((t) => ({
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
          source: "backtest" as const,
        })),
      });
      void queryClient.invalidateQueries({ queryKey: ["trades"] });
      const missingInRange = missing.filter(
        (m) => m.date >= (range[0]?.date ?? "") && m.date <= (range[range.length - 1]?.date ?? ""),
      );
      const built = buildReport(
        params,
        range[0]?.date ?? "",
        range[range.length - 1]?.date ?? "",
        range.length,
        result,
        missingInRange,
        saved.saved,
        saved.cleared,
      );
      setReport(built);
      try {
        const meta: LastRunMeta = {
          params,
          fromDate: built.fromDate,
          toDate: built.toDate,
          dayCount: built.dayCount,
          candleCount: result.candleCount,
          warmupCandles: result.warmupCandles,
          signalCount: result.signalCount,
          savedCount: saved.saved,
          tradeCount: result.trades.length,
        };
        localStorage.setItem(LAST_RUN_KEY, JSON.stringify(meta));
      } catch {
        // storage unavailable; the report simply won't survive a reload
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
      setProgress(null);
    }
  };
  const executeRef = useRef(execute);
  executeRef.current = execute;

  // Auto-run once on load when the journal has NO backtest rows yet: the
  // user asked for results without pressing anything （不用現場跑，跑好直接
  // 顯示）. The run now happens SERVER-SIDE (ensureDefaultBacktest: one
  // action call over the DB-cached ticks, idempotent no-op when rows
  // already exist) — the old browser-side run needed 21 sequential day
  // downloads and never completed in production, leaving the journal
  // empty with no error shown. If the server call itself fails, fall back
  // to the browser-side engine; if that also fails, show the error with a
  // retry button. Defaults: 5K / 全盤 / every cached day / Swing Period 20
  // × Multiplier 3.5 / 1 口 / 滑價 1 點 / 每日收盤平倉 / no SL-TP.
  const autoRanRef = useRef(false);
  useEffect(() => {
    if (autoRanRef.current || running) return;
    if (!tradesReady || days.length === 0) return;
    if (storedBacktest.length > 0) return;
    autoRanRef.current = true;
    setAutoError(null);
    setAutoPhase("server");
    void (async () => {
      try {
        const res = await api.ensureDefaultBacktest({});
        if (res.ran && res.saved > 0 && res.candleCount != null && res.fromDate && res.toDate) {
          // Persist the run meta so reloads rebuild the identical report
          // header from the stored rows (same contract as a browser run).
          try {
            const meta: LastRunMeta = {
              params: {
                tf: "5",
                mode: "all",
                period: res.period,
                multiplier: res.multiplier,
                qty: 1,
                slippage: 1,
                pointValue: 200,
                feePerSide: 50,
                taxRate: 0.00002,
                eodClose: true,
                stopLoss: 0,
                takeProfit: 0,
              },
              fromDate: res.fromDate,
              toDate: res.toDate,
              dayCount: res.dayCount,
              candleCount: res.candleCount,
              warmupCandles: res.warmupCandles ?? res.period * 2,
              signalCount: res.signalCount ?? res.saved,
              savedCount: res.saved,
              tradeCount: res.saved,
            };
            localStorage.setItem(LAST_RUN_KEY, JSON.stringify(meta));
          } catch {
            // storage unavailable; the report still rebuilds with defaults
          }
        }
        await queryClient.invalidateQueries({ queryKey: ["trades"] });
        setAutoPhase(null);
        if (!res.ran && res.existing === 0 && res.saved === 0) {
          // Server had nothing to run on (no cached days server-side):
          // fall through to the browser-side engine as a last resort.
          throw new Error("伺服器端無快取交易日可供回測");
        }
      } catch (serverErr) {
        // Server path failed: try the browser-side engine once, and if it
        // fails too, SAY SO visibly (the old code failed silently here).
        setAutoPhase("client");
        const params: BacktestParams = {
          tf: "5",
          mode: "all",
          period: 20,
          multiplier: 3.5,
          qty: 1,
          slippage: 1,
          pointValue: 200,
          feePerSide: 50,
          taxRate: 0.00002,
          eodClose: true,
          stopLoss: 0,
          takeProfit: 0,
        };
        await executeRef.current(params, days);
        setAutoPhase(null);
        setAutoError(
          `伺服器自動回測失敗（${serverErr instanceof Error ? serverErr.message : String(serverErr)}），已改用瀏覽器端計算；若下方仍無報告，請按「重新嘗試自動回測」。`,
        );
      }
    })();
  }, [tradesReady, days, storedBacktest.length, running, autoRetryTick, queryClient]);

  const spark = useMemo(() => {
    const pts = shownReport?.curve ?? [];
    if (pts.length < 2) return null;
    const w = 520;
    const h = 90;
    const pad = 5;
    const lo = Math.min(0, ...pts);
    const hi = Math.max(0, ...pts);
    const span = hi - lo || 1;
    const x = (i: number) => pad + (i / (pts.length - 1)) * (w - pad * 2);
    const y = (v: number) => pad + ((hi - v) / span) * (h - pad * 2);
    return {
      polyline: pts.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" "),
      zeroY: y(0),
      w,
      h,
      endPositive: (pts[pts.length - 1] ?? 0) >= 0,
    };
  }, [shownReport]);

  const tfLabel = (k: Timeframe) => (k === "D" ? "日K" : `${k}K`);

  return (
    <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3" aria-label="回測報告">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-[var(--text)]">回測報告</h2>
        <span className="text-xs text-[var(--dim)]">Swing 訊號 TICK 進出場・預設參數自動執行</span>
      </div>

      {tradesReady && storedBacktest.length === 0 && !shownReport && (
        <div className="mt-2 rounded border border-[var(--accent)] bg-[var(--bg)] px-2.5 py-2 text-xs" aria-live="polite" aria-label="自動回測狀態">
          {autoPhase === "server" && (
            <p className="text-[var(--text)]">自動回測執行中：伺服器正在以預設參數計算並寫入流水帳，請稍候…</p>
          )}
          {autoPhase === "client" && (
            <p className="text-[var(--text)]">自動回測執行中：伺服器路徑失敗，改用瀏覽器端逐日載入計算中…</p>
          )}
          {autoPhase == null && !running && (
            <p className="text-[var(--text)]">自動回測尚未完成：流水帳目前沒有回測紀錄。</p>
          )}
          {autoError && <p className="mt-1 text-[#f0b90b]">{autoError}</p>}
          {autoPhase == null && !running && (
            <button
              type="button"
              onClick={() => {
                autoRanRef.current = false;
                setError(null);
                setAutoError(null);
                setAutoRetryTick((t) => t + 1);
              }}
              className="mt-1.5 min-h-9 rounded bg-[var(--accent)] px-3 text-xs font-semibold text-[var(--on-accent)]"
            >
              重新嘗試自動回測
            </button>
          )}
        </div>
      )}

      {progress && (
        <div className="mt-3" aria-live="polite">
          <div className="h-2 overflow-hidden rounded bg-[var(--bg)]">
            <div
              className="h-full bg-[var(--accent)] transition-all"
              style={{ width: `${progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0}%` }}
            />
          </div>
          <p className="mt-1 text-xs text-[var(--dim)]">
            {progress.label}（{progress.done}/{progress.total} 日）
          </p>
        </div>
      )}
      {error && <p className="mt-2 text-sm text-[#e8452c]">回測失敗：{error}</p>}

      {shownReport && (
        <div className="mt-3 rounded border border-[var(--border)] p-2.5">
          <p className="text-xs font-semibold text-[var(--dim)]">
            回測報告｜{shownReport.fromDate} ~ {shownReport.toDate}（{shownReport.dayCount} 個交易日
            {shownReport.candleCount != null ? `、${shownReport.candleCount} 根 ${tfLabel(shownReport.params.tf)}` : ""}
            {shownReport.warmupCandles != null ? `、暖機 ${shownReport.warmupCandles} 根` : ""}
            {shownReport.signalCount != null ? `、訊號 ${shownReport.signalCount} 次` : ""}）｜已寫入流水帳 {shownReport.savedCount} 筆
            {shownReport.clearedCount > 0 ? `（清除上一輪 ${shownReport.clearedCount} 筆）` : ""}
            {shownReport.restored ? "（開啟頁面即顯示，未重新執行）" : ""}
          </p>
          <div className={`mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm ${MONO}`}>
            <span>總淨損益 <span className={pnlColor(shownReport.totalNet)}>{fmtTwd(shownReport.totalNet)}</span></span>
            <span>交易 <span className="text-[var(--text)]">{shownReport.trades.length}</span> 次</span>
            <span>勝率 <span className="text-[var(--text)]">{shownReport.winRate != null ? `${shownReport.winRate.toFixed(1)}%` : "—"}</span></span>
            <span>平均獲利 <span className="text-[#e8452c]">{shownReport.avgWin != null ? fmtTwd(shownReport.avgWin) : "—"}</span></span>
            <span>平均虧損 <span className="text-[#1faa6b]">{shownReport.avgLoss != null ? fmtTwd(shownReport.avgLoss) : "—"}</span></span>
            <span>獲利因子 <span className="text-[var(--text)]">{shownReport.profitFactor != null ? (shownReport.profitFactor === Infinity ? "∞" : shownReport.profitFactor.toFixed(2)) : "—"}</span></span>
            <span>最大回撤 <span className="text-[var(--text)]">{fmtTwd(shownReport.maxDd)}{shownReport.maxDdPct != null ? `（${shownReport.maxDdPct.toFixed(1)}%）` : ""}</span></span>
            <span>最大連續虧損 <span className="text-[var(--text)]">{shownReport.maxConsecLoss}</span> 次</span>
            <span>平均持倉 <span className="text-[var(--text)]">{shownReport.avgHoldMinutes != null ? `${shownReport.avgHoldMinutes.toFixed(0)} 分` : "—"}</span></span>
          </div>
          <div className={`mt-1.5 flex flex-wrap gap-x-5 gap-y-1 text-sm ${MONO}`}>
            <span>多單 {shownReport.longStats.count} 次／淨 <span className={pnlColor(shownReport.longStats.net)}>{fmtTwd(shownReport.longStats.net)}</span>／勝率 {shownReport.longStats.winRate != null ? `${shownReport.longStats.winRate.toFixed(1)}%` : "—"}</span>
            <span>空單 {shownReport.shortStats.count} 次／淨 <span className={pnlColor(shownReport.shortStats.net)}>{fmtTwd(shownReport.shortStats.net)}</span>／勝率 {shownReport.shortStats.winRate != null ? `${shownReport.shortStats.winRate.toFixed(1)}%` : "—"}</span>
          </div>
          {spark ? (
            <svg viewBox={`0 0 ${spark.w} ${spark.h}`} className="mt-2 h-[90px] w-full max-w-2xl" role="img" aria-label="回測累計損益曲線">
              <line x1={0} x2={spark.w} y1={spark.zeroY} y2={spark.zeroY} stroke="var(--border)" strokeWidth={1} />
              <polyline points={spark.polyline} fill="none" stroke={spark.endPositive ? "#e8452c" : "#1faa6b"} strokeWidth={1.6} />
            </svg>
          ) : (
            <p className="mt-1 text-xs text-[var(--dim)]">本輪回測沒有產生交易（訊號不足或全在暖機期內）。</p>
          )}

          <p className={`mt-2 text-xs leading-relaxed text-[var(--dim)] ${MONO}`}>
            參數快照：刻度 {tfLabel(shownReport.params.tf)}／盤別 {shownReport.params.mode === "all" ? "全盤" : "僅日盤"}／
            Swing Period {shownReport.params.period}、Multiplier {shownReport.params.multiplier}／口數 {shownReport.params.qty}／
            滑價 {shownReport.params.slippage} 點／每點 {shownReport.params.pointValue} 元／手續費 {shownReport.params.feePerSide} 元／邊／口／
            期交稅 {(shownReport.params.taxRate * 100).toFixed(3)}%／每日收盤平倉 {shownReport.params.eodClose ? "開" : "關"}／
            停損 {shownReport.params.stopLoss > 0 ? `${shownReport.params.stopLoss} 點` : "不設"}／停利 {shownReport.params.takeProfit > 0 ? `${shownReport.params.takeProfit} 點` : "不設"}
          </p>
          {shownReport.params.tf === "D" && shownReport.candleCount != null && (
            <p className="mt-1 text-xs font-semibold text-[#f0b90b]">
              注意：日K 根數僅 {shownReport.candleCount} 根（暖機即需 {shownReport.warmupCandles} 根），樣本不足，結果僅供參考。
            </p>
          )}
          {shownReport.contractChanges.length > 0 && (
            <p className="mt-1 text-xs text-[var(--dim)]">
              換月註記：{shownReport.contractChanges.map((c) => `${c.date} 起近月合約由 ${c.from} 換為 ${c.to}`).join("；")}
              。指標與訊號跨換月日連續計算，價格跳空會反映在損益中
              {shownReport.params.eodClose ? "（每日收盤平倉已避免持倉跨換月夜）" : "（未開每日平倉時持倉會跨換月日）"}。
            </p>
          )}
          {shownReport.missingInRange.map((m) => (
            <p key={m.date} className="mt-1 text-xs text-[#f0b90b]">
              缺日註記：{m.date} 無資料（{m.reason}），該日前後 K 棒直接相接，訊號與損益可能受跳空影響。
            </p>
          ))}

          {shownReport.daily.length > 0 && (
            <div className="mt-2 overflow-x-auto">
              <table className={`w-full text-sm ${MONO}`}>
                <thead>
                  <tr className="text-left text-xs text-[var(--dim)]">
                    <th className="py-1 pr-3 font-normal">出場日期</th>
                    <th className="py-1 pr-3 font-normal">交易次數</th>
                    <th className="py-1 font-normal">當日淨損益</th>
                  </tr>
                </thead>
                <tbody>
                  {shownReport.daily.map((d) => (
                    <tr key={d.date} className="border-t border-[var(--border)]">
                      <td className="py-1 pr-3">{d.date}</td>
                      <td className="py-1 pr-3">{d.count}</td>
                      <td className={`py-1 ${pnlColor(d.net)}`}>{fmtTwd(d.net)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {shownReport.trades.length > 0 && (
            <p className="mt-2 text-xs text-[var(--dim)]">
              逐筆交易見下方流水帳（來源＝回測），圖上標記可用「回測標記」開關顯示／隱藏；匯出可選「僅回測」。
              第一筆交易：{shownReport.trades[0]?.side === "long" ? "多" : "空"} 進 {shownReport.trades[0]?.entryTime.slice(5, 16).replace("T", " ")} @ {fmtPrice(shownReport.trades[0]?.entryPrice ?? 0)}，
              出 {shownReport.trades[0]?.exitTime.slice(5, 16).replace("T", " ")} @ {fmtPrice(shownReport.trades[0]?.exitPrice ?? 0)}（{shownReport.trades[0]?.exitReason}），
              淨 <span className={pnlColor(shownReport.trades[0]?.netTwd ?? 0)}>{fmtTwd(shownReport.trades[0]?.netTwd ?? 0)}</span>。
            </p>
          )}
        </div>
      )}
    </section>
  );
}
