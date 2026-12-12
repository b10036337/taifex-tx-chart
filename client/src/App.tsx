import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
Check,
Download,
Pause,
Play,
RefreshCw,
SkipBack,
SkipForward,
StepForward,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import {
  Chart,
  type BigOrderMark,
  type DashboardData,
  type DashboardPos,
  type FlowData,
  type FvgBox,
  type IndicatorData,
  type MaFlags,
  type ObBox,
  type TradeMark,
} from "./components/Chart";
import { BacktestPanel } from "./components/BacktestPanel";
import { TradeJournal } from "./components/TradeJournal";
import {
advanceOrderFlow,
aggregateIntraday,
atrSeries,
bollinger,
bucketStart,
buildFootprint,
clockOf,
computeCDP,
countUpToSec,
DAY_END,
DAY_START,
decodeTicks,
detectFvg,
detectOrderBlocks,
firstIndexAtOrAfter,
fmtPrice,
fmtSigned,
fmtVol,
isoToTradingPos,
macd,
newOrderFlowState,
partialDayCandle,
rsi,
sessionOHLC,
stochasticKD,
tickRuleSides,
vuManChuSwing,
type Candle,
type CdpLevels,
type OrderFlowState,
type SessionMode,
type TickData,
type TickSides,
type Timeframe,
} from "./lib/market";

type Dataset = ApiResponse<typeof api, "getDataset">;
type DaySummary = Dataset["days"][number];

const SPEEDS = [10, 60, 300, 1000] as const;
const TF_LABELS: { key: Timeframe; label: string }[] = [
  { key: "D", label: "日K" },
  { key: "60", label: "60K" },
  { key: "5", label: "5K" },
  { key: "1", label: "1K" },
];
const INITIAL_VISIBLE: Record<Timeframe, number> = { D: 40, "60": 40, "5": 120, "1": 180 };

const MONO = "font-[ui-monospace,SFMono-Regular,Consolas,monospace] tabular-nums";

// ---- Indicator settings (toggles + parameters, persisted) ------------------
interface IndicatorSettings {
  kd: { enabled: boolean; rsv: number; kSmooth: number; dSmooth: number };
  macd: { enabled: boolean; fast: number; slow: number; signal: number };
  rsi: { enabled: boolean; period: number };
  bollinger: { enabled: boolean; period: number; mult: number };
  cdp: { enabled: boolean };
  vmc: { enabled: boolean; period: number; mult: number };
  fvg: {
    enabled: boolean;
    minGap: number;
    filterMode: "points" | "atr";
    atrMult: number;
    atrPeriod: number;
    mitigation: "touch" | "close";
    maxAge: number; // shared with Order Blocks (0 = unlimited)
    maxZones: number;
    showFilled: boolean;
  };
  ob: {
    enabled: boolean;
    atrPeriod: number;
    dispMult: number;
    lookback: number;
    mitigation: "touch" | "close";
    maxZones: number;
    showFilled: boolean;
  };
  dashboard: { enabled: boolean; position: DashboardPos };
  alerts: { enabled: boolean };
  flow: { delta: boolean; big: boolean; bigThreshold: number };
  fp: { enabled: boolean; step: number; imbalance: number };
}

const DEFAULT_IND: IndicatorSettings = {
  kd: { enabled: true, rsv: 9, kSmooth: 3, dSmooth: 3 },
  macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
  rsi: { enabled: true, period: 14 },
  bollinger: { enabled: true, period: 20, mult: 2 },
  cdp: { enabled: true },
  vmc: { enabled: true, period: 20, mult: 3.5 },
  fvg: {
    enabled: true, minGap: 5, filterMode: "points", atrMult: 0.1, atrPeriod: 14,
    mitigation: "touch", maxAge: 200, maxZones: 20, showFilled: false,
  },
  ob: { enabled: true, atrPeriod: 14, dispMult: 1.0, lookback: 10, mitigation: "close", maxZones: 20, showFilled: false },
  dashboard: { enabled: true, position: "tr" },
  alerts: { enabled: false },
  flow: { delta: true, big: true, bigThreshold: 50 },
  fp: { enabled: true, step: 5, imbalance: 3 },
};

const IND_STORAGE_KEY = "tx-indicator-settings-v1";

function loadIndicatorSettings(): IndicatorSettings {
  try {
    const raw = localStorage.getItem(IND_STORAGE_KEY);
    if (!raw) return DEFAULT_IND;
    const p = JSON.parse(raw) as Partial<IndicatorSettings>;
    return {
      kd: { ...DEFAULT_IND.kd, ...p.kd },
      macd: { ...DEFAULT_IND.macd, ...p.macd },
      rsi: { ...DEFAULT_IND.rsi, ...p.rsi },
      bollinger: { ...DEFAULT_IND.bollinger, ...p.bollinger },
      cdp: { ...DEFAULT_IND.cdp, ...p.cdp },
      vmc: { ...DEFAULT_IND.vmc, ...p.vmc },
      fvg: { ...DEFAULT_IND.fvg, ...p.fvg },
      ob: { ...DEFAULT_IND.ob, ...p.ob },
      dashboard: { ...DEFAULT_IND.dashboard, ...p.dashboard },
      alerts: { ...DEFAULT_IND.alerts, ...p.alerts },
      flow: { ...DEFAULT_IND.flow, ...p.flow },
      fp: { ...DEFAULT_IND.fp, ...p.fp },
    };
  } catch {
    return DEFAULT_IND;
  }
}

const fmt1 = (v: number | null | undefined) => (v == null ? "—" : v.toFixed(1));

// ---- On-demand cache panel ---------------------------------------------------
// Loading is lazy now (no scheduled sync): selecting an uncached date loads
// it DB cache -> GitHub data cache -> Google Drive, in that order. Days that
// came from Drive are listed here as pending write-back to GitHub; the
// artifact cannot push to the private repo itself, so the panel offers the
// exact files to download and a "mark as pushed" confirmation.

function downloadTextFile(name: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function CachePanel({
  onRetry,
}: {
  onRetry: (date: string, stage: string) => void;
}) {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["cacheStatus"], queryFn: () => api.getCacheStatus({}) });
  const [actionError, setActionError] = useState<string | null>(null);
  const [exportedDate, setExportedDate] = useState<string | null>(null);

  const exportMut = useMutation({
    mutationFn: async (date: string) => await api.exportPendingDay({ date }),
    onSuccess: (data) => {
      setActionError(null);
      downloadTextFile(data.path.split("/").pop() ?? "day.json", data.content);
      downloadTextFile("index.json", data.indexContent);
      setExportedDate(data.date);
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });
  const markMut = useMutation({
    mutationFn: async (date: string) => await api.markPushed({ date }),
    onSuccess: () => {
      setActionError(null);
      void queryClient.invalidateQueries({ queryKey: ["cacheStatus"] });
      void queryClient.invalidateQueries({ queryKey: ["dataset"] });
    },
    onError: (e) => setActionError(e instanceof Error ? e.message : String(e)),
  });

  const pending = status.data?.pendingPush ?? [];
  const failures = status.data?.failures ?? [];

  return (
    <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed text-[var(--dim)]" aria-label="資料快取">
      <h2 className="text-sm font-semibold text-[var(--text)]">資料快取（按需載入）</h2>
      <p className="mt-2">
        已取消每日自動同步。選到尚未讀過的日期時，依序查詢：本地快取 → GitHub 資料快取
        （b10036337/taifex-tx-chart 的 data/tx）→ Google Drive；讀過的日期會存入快取，下次直接開啟。
        目前快取共 <span className={MONO}>{status.data?.cachedDays ?? "—"}</span> 個交易日。
      </p>
      {actionError && <p className="mt-2 text-[#e8452c]">操作失敗：{actionError}</p>}

      <h3 className="mt-3 text-sm font-semibold text-[var(--text)]">待寫回 GitHub</h3>
      {pending.length === 0 ? (
        <p className="mt-1">目前沒有待寫回的日期（從 Drive 新讀入的日期會列在這裡）。</p>
      ) : (
        <ul className="mt-1 space-y-2">
          {pending.map((p) => (
            <li key={p.date} className="rounded border border-[var(--border)] p-2">
              <div className={MONO}>
                {p.date}（{p.contract}，{p.tickCount.toLocaleString("en-US")} 筆）
              </div>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  onClick={() => exportMut.mutate(p.date)}
                  disabled={exportMut.isPending}
                  className="flex min-h-9 items-center gap-1.5 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--text)] disabled:opacity-60"
                >
                  <Download size={14} /> 下載寫回檔案
                </button>
                <button
                  type="button"
                  onClick={() => markMut.mutate(p.date)}
                  disabled={markMut.isPending}
                  className="flex min-h-9 items-center gap-1.5 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--text)] disabled:opacity-60"
                >
                  <Check size={14} /> 標記已寫回
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="mt-2 text-xs">
        本介面無法直接 push 到 GitHub（repo 公開僅代表可讀，寫入仍需要你的 GitHub 授權）。按「下載寫回檔案」會取得
        data/tx/日期.json 與更新後的 data/index.json；在對話中請 Muse 代為 push 並經你批准後執行，
        完成後回來按「標記已寫回」清除標記。{exportedDate && <span>已下載 {exportedDate} 的寫回檔案。</span>}
      </p>

      {failures.length > 0 && (
        <>
          <h3 className="mt-3 text-sm font-semibold text-[var(--text)]">載入失敗紀錄</h3>
          <ul className="mt-1 space-y-1.5">
            {failures.map((f) => (
              <li key={f.date} className="flex flex-wrap items-start justify-between gap-2">
                <span>
                  <span className={MONO}>{f.date}</span>：{f.reason}
                  <span className="block text-xs">
                    嘗試時間 {new Date(f.attemptedAt).toLocaleString("zh-TW", { hour12: false })}（失敗結果已快取，不會重複下載）
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => onRetry(f.date, f.stage)}
                  className="flex min-h-9 shrink-0 items-center gap-1.5 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--text)]"
                >
                  <RefreshCw size={14} /> 重試 {f.date}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

// ---- Footprint panel -------------------------------------------------------
// Per-price-level estimated buy/sell distribution for one candle (the
// hovered candle, or the latest/forming one). All numbers are tick-rule
// estimates — the source ticks have no quotes or order book.

function FootprintPanel({
  ticks,
  sides,
  candle,
  title,
  step,
  imbalance,
}: {
  ticks: TickData;
  sides: TickSides;
  candle: Candle | undefined;
  title: string;
  step: number;
  imbalance: number;
}) {
  const fp = useMemo(() => {
    if (!candle || candle.firstTick < 0) return null;
    return buildFootprint(ticks, sides, candle.firstTick, candle.lastTick, step);
  }, [ticks, sides, candle, step]);

  if (!candle) {
    return <p className="mt-2 text-sm text-[var(--dim)]">尚無 K 棒可顯示。</p>;
  }
  if (candle.firstTick < 0 || !fp) {
    return (
      <p className="mt-2 text-sm text-[var(--dim)]">
        此 K 棒沒有 tick 明細（日K歷史 K 棒僅有日彙總），Footprint 僅能顯示有 tick 資料的 K 棒（分鐘 K 或當日日K）。
      </p>
    );
  }
  const maxTotal = Math.max(1, ...fp.levels.map((l) => l.total));
  return (
    <div className="mt-2">
      <p className={`text-xs text-[var(--dim)] ${MONO}`}>
        {title}｜總量 {fmtVol(fp.totalVol)}｜買 {fmtVol(fp.buy)}｜賣 {fmtVol(fp.sell)}｜Δ{" "}
        <span className={fp.delta > 0 ? "text-[#e8452c]" : fp.delta < 0 ? "text-[#1faa6b]" : ""}>
          {fmtSigned(fp.delta)}
        </span>
        ｜{step} 點一階（價格為該階下限）｜失衡 ≥ {imbalance} 倍高亮
      </p>
      <div className="mt-2 space-y-0.5" role="table" aria-label="Footprint 量價分布">
        <div className="flex items-center gap-2 text-[11px] text-[var(--dim)]" role="row">
          <span className="flex-1 text-right">估算賣量</span>
          <span className="w-16 text-center">價格</span>
          <span className="flex-1">估算買量</span>
        </div>
        {fp.levels.map((l) => {
          const buyImb = l.sell > 0 && l.buy >= l.sell * imbalance;
          const sellImb = l.buy > 0 && l.sell >= l.buy * imbalance;
          const isPoc = l.price === fp.poc;
          const w = `${Math.max(2, (l.total / maxTotal) * 100)}%`;
          return (
            <div key={l.price} className={`flex items-center gap-2 text-xs ${MONO}`} role="row">
              <div className="flex flex-1 items-center justify-end gap-1.5">
                <div className="flex h-3.5 items-center justify-end" style={{ width: w }}>
                  <div className={`h-full w-full ${sellImb ? "bg-[#1faa6b]" : "bg-[#1faa6b]/45"}`} />
                </div>
                <span className={`w-12 text-right ${sellImb ? "font-bold text-[#1faa6b]" : ""}`}>
                  {fmtVol(l.sell)}
                </span>
              </div>
              <div
                className={`w-16 text-center ${isPoc ? "font-bold text-[var(--accent)]" : "text-[var(--dim)]"}`}
              >
                {fmtPrice(l.price)}
                {isPoc ? " POC" : ""}
              </div>
              <div className="flex flex-1 items-center gap-1.5">
                <span className={`w-12 ${buyImb ? "font-bold text-[#e8452c]" : ""}`}>
                  {fmtVol(l.buy)}
                </span>
                <div className="flex h-3.5 items-center" style={{ width: w }}>
                  <div className={`h-full w-full ${buyImb ? "bg-[#e8452c]" : "bg-[#e8452c]/45"}`} />
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function NumField({
  label,
  value,
  min,
  max,
  step = 1,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex items-center gap-1">
      {label}
      <input
        type="number"
        aria-label={label}
        className="w-16 rounded border border-[var(--border)] bg-[var(--bg)] px-1.5 py-1 text-xs text-[var(--text)]"
        value={value}
        min={min}
        max={max}
        step={step}
        onChange={(e) => {
          const v = Number(e.target.value);
          if (Number.isFinite(v)) onChange(Math.min(max, Math.max(min, v)));
        }}
      />
    </label>
  );
}

export function App() {
  const dataset = useQuery({ queryKey: ["dataset"], queryFn: () => api.getDataset({}) });
  const days = useMemo(() => dataset.data?.days ?? [], [dataset.data]);
  const missing = dataset.data?.missing ?? [];

  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const activeDate = selectedDate ?? days[days.length - 1]?.date ?? null;

  // ---- On-demand loading of uncached dates --------------------------------
  // requestedDate: a date the user asked for that is not in the DB cache yet.
  // Flow: loadDay (GitHub layer; may return pending while an agent task
  // fetches through the GitHub connector) -> poll getLoadState -> on
  // github_miss (or user skip / timeout) loadDayFromDrive.
  const queryClient = useQueryClient();
  const [requestedDate, setRequestedDate] = useState<string | null>(null);
  const [loadStage, setLoadStage] = useState<"github" | "drive" | null>(null);
  const [loadMessage, setLoadMessage] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState<{ date: string; stage: string; reason: string } | null>(null);
  const [pickerDate, setPickerDate] = useState("");
  const pollStartRef = useRef(0);

  const finishLoad = (date: string) => {
    void queryClient.invalidateQueries({ queryKey: ["dataset"] });
    void queryClient.invalidateQueries({ queryKey: ["cacheStatus"] });
    setSelectedDate(date);
    setRequestedDate(null);
    setLoadStage(null);
    setLoadMessage(null);
    setLoadFailed(null);
  };

  const driveMut = useMutation({
    mutationFn: async (v: { date: string; retry?: boolean }) =>
      await api.loadDayFromDrive({ date: v.date, retry: v.retry ?? false }),
    onSuccess: (res, v) => {
      if (res.outcome === "loaded") {
        finishLoad(v.date);
      } else {
        setLoadStage(null);
        setLoadMessage(null);
        setLoadFailed({ date: v.date, stage: res.stage ?? "drive", reason: res.reason });
        void queryClient.invalidateQueries({ queryKey: ["cacheStatus"] });
        void queryClient.invalidateQueries({ queryKey: ["dataset"] });
      }
    },
    onError: (e, v) => {
      setLoadStage(null);
      setLoadMessage(null);
      setLoadFailed({
        date: v.date,
        stage: "drive",
        reason: e instanceof Error ? e.message : String(e),
      });
    },
  });
  const driveMutRef = useRef(driveMut.mutate);
  driveMutRef.current = driveMut.mutate;

  const loadMut = useMutation({
    mutationFn: async (v: { date: string; retry?: boolean }) =>
      await api.loadDay({ date: v.date, retry: v.retry ?? false }),
    onSuccess: (res, v) => {
      if (res.outcome === "loaded") {
        finishLoad(v.date);
      } else if (res.outcome === "pending") {
        if (res.stage === "drive") {
          setLoadStage("drive");
          setLoadMessage(`GitHub 無此日期，改從 Drive 下載解析 ${v.date}…（單日解析需數秒）`);
          driveMutRef.current({ date: v.date });
        } else {
          setLoadStage("github");
          setLoadMessage(res.reason);
          pollStartRef.current = Date.now();
        }
      } else {
        setLoadStage(null);
        setLoadMessage(null);
        setLoadFailed({ date: v.date, stage: res.stage ?? "github", reason: res.reason });
        void queryClient.invalidateQueries({ queryKey: ["cacheStatus"] });
        void queryClient.invalidateQueries({ queryKey: ["dataset"] });
      }
    },
    onError: (e, v) => {
      setLoadStage(null);
      setLoadMessage(null);
      setLoadFailed({
        date: v.date,
        stage: "github",
        reason: e instanceof Error ? e.message : String(e),
      });
    },
  });

  const requestDate = (date: string) => {
    if (!date) return;
    setPlaying(false);
    if (days.some((d) => d.date === date)) {
      setSelectedDate(date);
      setRequestedDate(null);
      setLoadStage(null);
      setLoadMessage(null);
      setLoadFailed(null);
      return;
    }
    setRequestedDate(date);
    setLoadFailed(null);
    setLoadStage("github");
    setLoadMessage(`正在查詢 GitHub 資料快取（${date}）…`);
    loadMut.mutate({ date });
  };

  const retryLoad = (date: string, stage: string) => {
    setPlaying(false);
    setRequestedDate(date);
    setLoadFailed(null);
    if (stage === "drive") {
      setLoadStage("drive");
      setLoadMessage(`正在從 Drive 重新下載解析 ${date}…（需數秒）`);
      driveMut.mutate({ date, retry: true });
    } else {
      setLoadStage("github");
      setLoadMessage(`正在重新查詢 GitHub 資料快取（${date}）…`);
      loadMut.mutate({ date, retry: true });
    }
  };

  const skipToDrive = (date: string) => {
    setLoadStage("drive");
    setLoadMessage(`正在從 Drive 下載解析 ${date}…（單日解析需數秒）`);
    driveMut.mutate({ date });
  };

  // Poll while the GitHub agent fetch is in flight.
  useEffect(() => {
    if (loadStage !== "github" || !requestedDate) return;
    const date = requestedDate;
    const iv = setInterval(() => {
      void (async () => {
        if (Date.now() - pollStartRef.current > 150_000) {
          setLoadStage(null);
          setLoadMessage(null);
          setLoadFailed({
            date,
            stage: "github",
            reason: "GitHub 讀取逾時（Muse 未在時間內回報），可重試或直接從 Drive 讀取",
          });
          return;
        }
        try {
          const st = await api.getLoadState({ date });
          if (st.status === "cached") {
            finishLoad(date);
          } else if (st.status === "github_miss") {
            setLoadStage("drive");
            setLoadMessage(`GitHub 無此日期，改從 Drive 下載解析 ${date}…（單日解析需數秒）`);
            driveMutRef.current({ date });
          } else if (st.status === "failed") {
            setLoadStage(null);
            setLoadMessage(null);
            setLoadFailed({ date, stage: "drive", reason: st.reason ?? st.detail });
          }
        } catch {
          // transient poll error; keep waiting until the timeout above
        }
      })();
    }, 4000);
    return () => clearInterval(iv);
    // finishLoad is a stable set of setState/invalidate calls.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadStage, requestedDate]);

  // If the requested day lands in the dataset by any path, select it.
  useEffect(() => {
    if (requestedDate && days.some((d) => d.date === requestedDate)) {
      finishLoad(requestedDate);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, requestedDate]);

  const dayQuery = useQuery({
    queryKey: ["dayTicks", activeDate],
    queryFn: () => api.getDayTicks({ date: activeDate ?? "" }),
    enabled: !!activeDate,
  });

  const ticks: TickData | null = useMemo(() => {
    if (!dayQuery.data) return null;
    return decodeTicks(dayQuery.data.startPrice, dayQuery.data.payload);
  }, [dayQuery.data]);

  // Previous trading day's ticks: warm-up history for the indicators and
  // the H/L/C source for CDP. Loaded lazily, one extra day at most.
  const datasetDays = dataset.data?.days ?? [];
  const activeIdxForPrev = datasetDays.findIndex((d) => d.date === (selectedDate ?? datasetDays[datasetDays.length - 1]?.date));
  const prevDate = activeIdxForPrev > 0 ? datasetDays[activeIdxForPrev - 1]?.date : undefined;
  const prevDayQuery = useQuery({
    queryKey: ["dayTicks", prevDate],
    queryFn: () => api.getDayTicks({ date: prevDate ?? "" }),
    enabled: !!prevDate,
  });
  const prevTicks: TickData | null = useMemo(() => {
    if (!prevDayQuery.data) return null;
    return decodeTicks(prevDayQuery.data.startPrice, prevDayQuery.data.payload);
  }, [prevDayQuery.data]);

  // Tick-rule side classification, computed once per loaded day (the source
  // ticks have no quotes/order book, so these are estimates by design).
  const sides: TickSides | null = useMemo(
    () => (ticks ? tickRuleSides(ticks) : null),
    [ticks],
  );
  const prevSides: TickSides | null = useMemo(
    () => (prevTicks ? tickRuleSides(prevTicks) : null),
    [prevTicks],
  );
  // Incremental order-flow accumulators: the current day advances with the
  // replay cursor instead of rescanning the day every frame; the previous
  // day's full-day flow (CVD warm-up) is cached per date/timeframe/session.
  const flowStateRef = useRef<{ key: string; ticks: TickData | null; state: OrderFlowState } | null>(null);
  const warmFlowRef = useRef<{ key: string; buy: number[]; sell: number[] } | null>(null);

  const [ind, setInd] = useState<IndicatorSettings>(loadIndicatorSettings);
  const [showParams, setShowParams] = useState(false);
  useEffect(() => {
    try {
      localStorage.setItem(IND_STORAGE_KEY, JSON.stringify(ind));
    } catch {
      // storage unavailable; settings simply won't persist
    }
  }, [ind]);

  // ---- View mode: watch (full day) vs replay (tick playback) ---------------
  const VIEW_MODE_KEY = "tx-view-mode-v1";
  const [viewMode, setViewModeState] = useState<"watch" | "replay">(() => {
    try {
      return localStorage.getItem(VIEW_MODE_KEY) === "replay" ? "replay" : "watch";
    } catch {
      return "watch";
    }
  });
  const viewModeRef = useRef(viewMode);
  viewModeRef.current = viewMode;

  // ---- Replay state -------------------------------------------------------
  const [cursor, setCursor] = useState(0); // ticks revealed so far
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(60);
  const cursorRef = useRef(0);
  const speedRef = useRef(60);
  speedRef.current = speed;

  // When a day's ticks arrive: watch mode reveals the complete day at once
  // (no autoplay); replay mode starts at the first tick with nothing of the
  // day revealed (anti-lookahead) and auto-starts.
  useEffect(() => {
    if (ticks) {
      if (viewModeRef.current === "watch") {
        cursorRef.current = ticks.count;
        setCursor(ticks.count);
        setPlaying(false);
      } else {
        cursorRef.current = 0;
        setCursor(0);
        setPlaying(true);
      }
    }
  }, [ticks]);

  // Switching modes never reloads data and keeps date/timeframe/session/
  // indicator settings. Watch -> full day immediately; replay -> restart
  // from the day's first tick.
  const switchViewMode = (m: "watch" | "replay") => {
    setViewModeState(m);
    viewModeRef.current = m;
    try {
      localStorage.setItem(VIEW_MODE_KEY, m);
    } catch {
      // storage unavailable; mode simply won't persist
    }
    if (!ticks) return;
    if (m === "watch") {
      setPlaying(false);
      cursorRef.current = ticks.count;
      setCursor(ticks.count);
    } else {
      cursorRef.current = 0;
      setCursor(0);
      setPlaying(true);
    }
  };

  useEffect(() => {
    cursorRef.current = cursor;
  }, [cursor]);

  useEffect(() => {
    if (!playing || !ticks) return;
    let raf = 0;
    let last = performance.now();
    // The playhead runs in market seconds. Long no-trade gaps (above all the
    // 05:00 -> 08:45 session break) are compressed so dead air never exceeds
    // roughly one real second at the current speed.
    let playhead =
      cursorRef.current > 0
        ? (ticks.sec[cursorRef.current - 1] ?? 0)
        : (ticks.sec[0] ?? 0) - 1;
    const step = (now: number) => {
      const dtReal = Math.min(0.25, (now - last) / 1000);
      last = now;
      const cur = cursorRef.current;
      if (cur >= ticks.count) {
        setPlaying(false);
        return;
      }
      playhead += speedRef.current * dtReal;
      const nextSec = ticks.sec[cur];
      if (nextSec != null && nextSec - playhead > speedRef.current) {
        playhead = nextSec - speedRef.current;
      }
      const next = Math.max(cur, countUpToSec(ticks, playhead));
      if (next !== cur) {
        cursorRef.current = next;
        setCursor(next);
      }
      if (next >= ticks.count) {
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, ticks]);

  const togglePlay = () => {
    if (!ticks) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (cursorRef.current >= ticks.count) {
      cursorRef.current = 0;
      setCursor(0);
    }
    setPlaying(true);
  };

  const seek = (next: number) => {
    if (!ticks) return;
    const clamped = Math.max(0, Math.min(ticks.count, next));
    cursorRef.current = clamped;
    setCursor(clamped);
  };

  const jumpToSec = (sec: number) => {
    if (!ticks) return;
    setPlaying(false);
    seek(firstIndexAtOrAfter(ticks, sec));
  };

  const stepTick = () => {
    setPlaying(false);
    seek(cursorRef.current + 1);
  };

  const nextMinute = () => {
    if (!ticks) return;
    setPlaying(false);
    const cur = cursorRef.current;
    const curSec = cur === 0 ? -1 : (ticks.sec[cur - 1] ?? 0);
    const target = (Math.floor(curSec / 60) + 1) * 60;
    seek(firstIndexAtOrAfter(ticks, target));
  };

  // ---- View state ---------------------------------------------------------
  const [tf, setTf] = useState<Timeframe>("5");
  const [mode, setMode] = useState<SessionMode>("all");
  const [maFlags, setMaFlags] = useState<MaFlags>({ ma5: true, ma10: true, ma20: false });
  const [hover, setHover] = useState<number | null>(null);

  const selectedIdx = days.findIndex((d) => d.date === activeDate);
  const summary: DaySummary | undefined = selectedIdx >= 0 ? days[selectedIdx] : undefined;
  const prevClose = selectedIdx > 0 ? days[selectedIdx - 1]?.close : undefined;

  // Candles for the current timeframe. Daily candles hide every day after
  // the replay day, and the replay day itself is the partial candle built
  // from revealed ticks only (no look-ahead).
  const { candles, labels, separator } = useMemo(() => {
    if (!ticks || !summary) {
      return { candles: [] as Candle[], labels: [] as string[], separator: null };
    }
    if (tf === "D") {
      const cs: Candle[] = [];
      const ls: string[] = [];
      let sep: { index: number; leftLabel: string; rightLabel: string } | null = null;
      for (let i = 0; i < selectedIdx; i++) {
        const d = days[i];
        if (!d) continue;
        cs.push({
          start: i,
          open: d.open,
          high: d.high,
          low: d.low,
          close: d.close,
          vol: d.totalVol,
          firstTick: -1,
          lastTick: -1,
        });
        ls.push(d.date.slice(5).replace("-", "/"));
        const prev = days[i - 1];
        if (prev && prev.contract !== d.contract) {
          sep = { index: i, leftLabel: prev.contract, rightLabel: d.contract };
        }
      }
      const partial = partialDayCandle(ticks, cursor, selectedIdx);
      if (partial) {
        cs.push(partial);
        ls.push(summary.date.slice(5).replace("-", "/"));
      }
      return { candles: cs, labels: ls, separator: sep };
    }
    const cs = aggregateIntraday(ticks, cursor, tf, mode);
    const ls = cs.map((c) => clockOf(c.start));
    let sep: { index: number; leftLabel: string; rightLabel: string } | null = null;
    if (mode === "all") {
      const idx = cs.findIndex((c) => c.start >= DAY_START);
      if (idx > 0) sep = { index: idx, leftLabel: "夜盤", rightLabel: "日盤" };
    }
    return { candles: cs, labels: ls, separator: sep };
  }, [ticks, summary, tf, mode, cursor, days, selectedIdx]);

  // ---- Indicators -----------------------------------------------------------
  // Computed on the candles revealed so far only (no look-ahead). Intraday
  // timeframes prepend the previous trading day's complete candles as
  // warm-up, then slice the prefix off; the daily timeframe already carries
  // its own history. The forming candle's values update with every tick.
  const indicators: IndicatorData = useMemo(() => {
    const empty: IndicatorData = {
      bollinger: null, cdp: null, vmc: null, kd: null, macd: null, rsi: null,
      fvg: null, ob: null, dashboard: null, flow: null, bigOrders: null,
      formingLast: false,
    };
    if (!ticks || !summary || candles.length === 0) return empty;
    let warm: Candle[] = [];
    if (tf !== "D" && prevTicks) {
      warm = aggregateIntraday(prevTicks, prevTicks.count, tf, mode);
    }
    const combined = warm.length > 0 ? [...warm, ...candles] : candles;
    const off = warm.length;
    const cut = <T,>(arr: (T | null)[] | null): (T | null)[] | null =>
      arr ? arr.slice(off) : null;

    let cdpArr: (CdpLevels | null)[] | null = null;
    if (ind.cdp.enabled) {
      if (tf === "D") {
        cdpArr = candles.map((c) => {
          const prev = days[c.start - 1];
          return prev ? computeCDP(prev.high, prev.low, prev.close) : null;
        });
      } else {
        let levels: CdpLevels | null = null;
        const prevSummary = selectedIdx > 0 ? days[selectedIdx - 1] : undefined;
        if (mode === "day") {
          if (prevTicks) {
            const o = sessionOHLC(prevTicks, DAY_START, DAY_END);
            if (o) levels = computeCDP(o.high, o.low, o.close);
          }
        } else if (prevSummary) {
          levels = computeCDP(prevSummary.high, prevSummary.low, prevSummary.close);
        }
        cdpArr = candles.map(() => levels);
      }
    }

    const kdFull = ind.kd.enabled
      ? stochasticKD(combined, ind.kd.rsv, ind.kd.kSmooth, ind.kd.dSmooth)
      : null;
    const macdFull = ind.macd.enabled
      ? macd(combined, ind.macd.fast, ind.macd.slow, ind.macd.signal)
      : null;
    const bolFull = ind.bollinger.enabled
      ? bollinger(combined, ind.bollinger.period, ind.bollinger.mult)
      : null;
    const vmcFull = ind.vmc.enabled
      ? vuManChuSwing(combined, ind.vmc.period, ind.vmc.mult)
      : null;

    const forming = cursor > 0 && cursor < ticks.count;

    // ---- FVG + Order Block (ForexCracked Toolkit semantics) --------------
    // Zones formed in the warm-up day are kept when they reach into today;
    // zones mitigated or expired before today are dropped. Display caps keep
    // the most recent zones so dense 1K charts stay readable. Max zone age
    // is shared between FVG and OB (ind.fvg.maxAge).
    const mapZone = <Z extends { startIdx: number; formedIdx: number; touchIdx: number | null; filledIdx: number | null; expiredIdx: number | null }>(
      z: Z,
    ): (Z & { provisional: boolean }) | null => {
      const filledAdj = z.filledIdx == null ? null : z.filledIdx - off;
      const expiredAdj = z.expiredIdx == null ? null : z.expiredIdx - off;
      if (filledAdj != null && filledAdj < 0) return null;
      if (expiredAdj != null && expiredAdj < 0) return null;
      return {
        ...z,
        startIdx: Math.max(0, z.startIdx - off),
        formedIdx: z.formedIdx - off,
        touchIdx: z.touchIdx == null ? null : Math.max(0, z.touchIdx - off),
        filledIdx: filledAdj,
        expiredIdx: expiredAdj,
        provisional: forming && z.formedIdx === combined.length - 1,
      };
    };
    const capZones = <Z extends { formedIdx: number; filledIdx: number | null; expiredIdx: number | null }>(
      mapped: Z[],
      maxZones: number,
      showFilled: boolean,
    ): Z[] => {
      // Expired zones (Max zone age) are removed outright, never drawn.
      const unfilled = mapped
        .filter((z) => z.filledIdx == null && z.expiredIdx == null)
        .sort((a, b) => b.formedIdx - a.formedIdx)
        .slice(0, maxZones);
      const filledShown = showFilled
        ? mapped
            .filter((z) => z.filledIdx != null)
            .sort((a, b) => b.formedIdx - a.formedIdx)
            .slice(0, maxZones)
        : [];
      return [...unfilled, ...filledShown].sort((a, b) => a.formedIdx - b.formedIdx);
    };

    let fvgData: FvgBox[] | null = null;
    if (ind.fvg.enabled) {
      const atrF = ind.fvg.filterMode === "atr" ? atrSeries(combined, ind.fvg.atrPeriod) : null;
      const mapped: FvgBox[] = [];
      for (const z of detectFvg(combined, {
        minGapPoints: ind.fvg.minGap,
        minGapAtrMult: ind.fvg.filterMode === "atr" ? ind.fvg.atrMult : null,
        atr: atrF,
        mitigation: ind.fvg.mitigation,
        maxAge: ind.fvg.maxAge,
      })) {
        const m = mapZone(z);
        if (m) mapped.push(m);
      }
      fvgData = capZones(mapped, ind.fvg.maxZones, ind.fvg.showFilled);
    }

    let obData: ObBox[] | null = null;
    if (ind.ob.enabled) {
      const atrO = atrSeries(combined, ind.ob.atrPeriod);
      const mapped: ObBox[] = [];
      for (const z of detectOrderBlocks(combined, {
        atr: atrO,
        dispMult: ind.ob.dispMult,
        lookback: ind.ob.lookback,
        mitigation: ind.ob.mitigation,
        maxAge: ind.fvg.maxAge,
      })) {
        const m = mapZone(z);
        if (m) mapped.push(m);
      }
      obData = capZones(mapped, ind.ob.maxZones, ind.ob.showFilled);
    }

    // Dashboard counts count exactly the zones drawn as active: displayed,
    // unmitigated, unexpired, and confirmed (provisional zones excluded).
    let dashboardData: DashboardData | null = null;
    if (ind.dashboard.enabled && (fvgData || obData)) {
      const active = <Z extends { dir: "bull" | "bear"; filledIdx: number | null; provisional: boolean }>(
        arr: Z[] | null,
        dir: "bull" | "bear",
      ) => (arr ?? []).filter((z) => z.dir === dir && z.filledIdx == null && !z.provisional).length;
      const bullFvg = active(fvgData, "bull");
      const bearFvg = active(fvgData, "bear");
      const bullOb = active(obData, "bull");
      const bearOb = active(obData, "bear");
      dashboardData = {
        bullFvg, bearFvg, bullOb, bearOb,
        total: bullFvg + bearFvg + bullOb + bearOb,
        position: ind.dashboard.position,
      };
    }

    // ---- Order flow (tick-rule estimates): per-candle Delta + CVD --------
    // CVD is one continuous cumulative sum across the loaded series (the
    // previous trading day's candles warm it up, exactly like the other
    // indicators); with no previous day loaded it starts at this day's
    // night-session open.
    let flowData: FlowData | null = null;
    if (ind.flow.delta && sides) {
      if (tf === "D") {
        const n = candles.length;
        const buy: (number | null)[] = new Array(n).fill(null);
        const sell: (number | null)[] = new Array(n).fill(null);
        if (prevTicks && prevSides && selectedIdx > 0 && selectedIdx - 1 < n) {
          const st = newOrderFlowState();
          advanceOrderFlow(st, prevTicks, prevSides, prevTicks.count, "D", "all");
          buy[selectedIdx - 1] = st.buy[0] ?? null;
          sell[selectedIdx - 1] = st.sell[0] ?? null;
        }
        const key = `${summary.date}|D`;
        if (
          !flowStateRef.current ||
          flowStateRef.current.key !== key ||
          flowStateRef.current.ticks !== ticks
        ) {
          flowStateRef.current = { key, ticks, state: newOrderFlowState() };
        }
        advanceOrderFlow(flowStateRef.current.state, ticks, sides, cursor, "D", "all");
        const cur = flowStateRef.current.state;
        if (selectedIdx >= 0 && selectedIdx < n && cur.buy.length > 0) {
          buy[selectedIdx] = cur.buy[0] ?? null;
          sell[selectedIdx] = cur.sell[0] ?? null;
        }
        const delta = buy.map((b, i) =>
          b == null || sell[i] == null ? null : b - (sell[i] ?? 0),
        );
        const cvd: (number | null)[] = new Array(n).fill(null);
        let run = 0;
        let started = false;
        for (let i = 0; i < n; i++) {
          const d = delta[i];
          if (d != null) {
            run += d;
            started = true;
          }
          if (started) cvd[i] = run;
        }
        flowData = { buy, sell, delta, cvd };
      } else {
        let warmBuy: number[] = [];
        let warmSell: number[] = [];
        if (prevTicks && prevSides && warm.length > 0) {
          const wkey = `${prevDate ?? ""}|${tf}|${mode}`;
          if (warmFlowRef.current?.key !== wkey) {
            const st = newOrderFlowState();
            advanceOrderFlow(st, prevTicks, prevSides, prevTicks.count, tf, mode);
            warmFlowRef.current = { key: wkey, buy: st.buy, sell: st.sell };
          }
          warmBuy = warmFlowRef.current.buy;
          warmSell = warmFlowRef.current.sell;
        }
        const key = `${summary.date}|${tf}|${mode}`;
        if (
          !flowStateRef.current ||
          flowStateRef.current.key !== key ||
          flowStateRef.current.ticks !== ticks
        ) {
          flowStateRef.current = { key, ticks, state: newOrderFlowState() };
        }
        advanceOrderFlow(flowStateRef.current.state, ticks, sides, cursor, tf, mode);
        const allBuy = [...warmBuy, ...flowStateRef.current.state.buy];
        const allSell = [...warmSell, ...flowStateRef.current.state.sell];
        const buy: (number | null)[] = [];
        const sell: (number | null)[] = [];
        const delta: (number | null)[] = [];
        const cvd: (number | null)[] = [];
        let run = 0;
        for (let i = 0; i < combined.length; i++) {
          const b = allBuy[i];
          const s = allSell[i];
          if (b == null || s == null) continue;
          run += b - s;
          if (i >= off) {
            buy.push(b);
            sell.push(s);
            delta.push(b - s);
            cvd.push(run);
          }
        }
        flowData = { buy, sell, delta, cvd };
      }
    }

    // ---- Big-order marks: only ticks at or before the cursor -------------
    let bigOrders: BigOrderMark[] | null = null;
    if (ind.flow.big && sides) {
      const list: BigOrderMark[] = [];
      if (tf === "D") {
        const idx = candles.length - 1;
        for (let i = 0; i < cursor; i++) {
          const v = ticks.vol[i] ?? 0;
          if (v >= ind.flow.bigThreshold) {
            list.push({ idx, price: ticks.price[i] ?? 0, vol: v, dir: sides.dir[i] ?? 0 });
          }
        }
      } else {
        const idxByStart = new Map<number, number>();
        candles.forEach((c, i) => idxByStart.set(c.start, i));
        for (let i = 0; i < cursor; i++) {
          const v = ticks.vol[i] ?? 0;
          if (v < ind.flow.bigThreshold) continue;
          const s = ticks.sec[i] ?? 0;
          if (mode === "day" && s < DAY_START) continue;
          const idx = idxByStart.get(bucketStart(s, tf));
          if (idx == null) continue;
          list.push({ idx, price: ticks.price[i] ?? 0, vol: v, dir: sides.dir[i] ?? 0 });
        }
      }
      if (list.length > 5000) {
        list.sort((a, b) => b.vol - a.vol);
        list.length = 5000;
        list.sort((a, b) => a.idx - b.idx);
      }
      bigOrders = list;
    }

    return {
      bollinger: bolFull
        ? { mid: cut(bolFull.mid) ?? [], upper: cut(bolFull.upper) ?? [], lower: cut(bolFull.lower) ?? [] }
        : null,
      cdp: cdpArr,
      vmc: vmcFull
        ? {
            filt: cut(vmcFull.filt) ?? [],
            upper: cut(vmcFull.upper) ?? [],
            lower: cut(vmcFull.lower) ?? [],
            rng: cut(vmcFull.rng) ?? [],
            fdir: vmcFull.fdir.slice(off),
            signals: vmcFull.signals.slice(off),
          }
        : null,
      kd: kdFull
        ? { k: cut(kdFull.k) ?? [], d: cut(kdFull.d) ?? [], rsv: cut(kdFull.rsv) ?? [] }
        : null,
      macd: macdFull
        ? { dif: cut(macdFull.dif) ?? [], signal: cut(macdFull.signal) ?? [], hist: cut(macdFull.hist) ?? [] }
        : null,
      rsi: ind.rsi.enabled ? cut(rsi(combined, ind.rsi.period)) : null,
      fvg: fvgData,
      ob: obData,
      dashboard: dashboardData,
      flow: flowData,
      bigOrders,
      formingLast: forming,
    };
  }, [ticks, summary, candles, tf, mode, prevTicks, prevDate, sides, prevSides, ind, days, selectedIdx, cursor]);

  // ---- Zone alerts (replay mode only): toast when a new FVG / OB is ------
  // CONFIRMED (its forming candle has closed). Watch mode never alerts, and
  // no browser notification permission is requested. Seeking backwards
  // forgets zones confirmed after the rewind point so they can alert again.
  interface ZoneAlert { id: number; text: string }
  const [zoneAlerts, setZoneAlerts] = useState<ZoneAlert[]>([]);
  const alertSeenRef = useRef(new Map<string, number>());
  const alertPrevCursorRef = useRef(0);
  const alertPrevEnabledRef = useRef(false);
  const alertIdRef = useRef(0);
  useEffect(() => {
    const prevCursor = alertPrevCursorRef.current;
    alertPrevCursorRef.current = cursor;
    if (cursor < prevCursor) {
      const lastConfirmed = candles.length - 2;
      for (const [k, fi] of alertSeenRef.current) {
        if (fi > lastConfirmed) alertSeenRef.current.delete(k);
      }
    }
    const justEnabled = ind.alerts.enabled && !alertPrevEnabledRef.current;
    alertPrevEnabledRef.current = ind.alerts.enabled;
    if (viewMode !== "replay" || !ind.alerts.enabled || !ticks) return;
    const fresh: ZoneAlert[] = [];
    const consider = (kind: "FVG" | "OB", z: FvgBox | ObBox) => {
      if (z.provisional || z.formedIdx < 0) return;
      const key = `${activeDate}|${tf}|${mode}|${kind}|${z.dir}|${z.formedIdx}|${z.top}|${z.bottom}`;
      if (alertSeenRef.current.has(key)) return;
      alertSeenRef.current.set(key, z.formedIdx);
      if (justEnabled) return; // enabling mid-replay seeds silently
      const c = candles[z.formedIdx];
      const when = tf === "D" ? (days[c?.start ?? 0]?.date ?? "") : c ? clockOf(c.start, true) : "";
      fresh.push({
        id: ++alertIdRef.current,
        text: `${when} 新${z.dir === "bull" ? "多頭" : "空頭"} ${kind} 確認形成：區間 ${fmtPrice(z.bottom)} – ${fmtPrice(z.top)}`,
      });
    };
    indicators.fvg?.forEach((z) => consider("FVG", z));
    indicators.ob?.forEach((z) => consider("OB", z));
    if (fresh.length > 0) {
      setZoneAlerts((a) => [...a, ...fresh].slice(-4));
      for (const f of fresh) {
        setTimeout(() => setZoneAlerts((a) => a.filter((x) => x.id !== f.id)), 9000);
      }
    }
  }, [indicators, viewMode, ind.alerts.enabled, cursor, ticks, candles, activeDate, tf, mode, days]);

  // Quote-strip stats as of the replay cursor.
  const live = useMemo(() => {
    if (!ticks || cursor <= 0) return null;
    let high = -Infinity;
    let low = Infinity;
    for (let i = 0; i < cursor; i++) {
      const p = ticks.price[i] ?? 0;
      if (p > high) high = p;
      if (p < low) low = p;
    }
    return {
      last: ticks.price[cursor - 1] ?? 0,
      open: ticks.price[0] ?? 0,
      high,
      low,
      vol: ticks.cumVol[cursor - 1] ?? 0,
      sec: ticks.sec[cursor - 1] ?? 0,
    };
  }, [ticks, cursor]);

  const change = live && prevClose != null ? live.last - prevClose : null;
  const changePct = change != null && prevClose ? (change / prevClose) * 100 : null;
  const changeColor =
    change == null ? "text-[var(--dim)]" : change > 0 ? "text-[#e8452c]" : change < 0 ? "text-[#1faa6b]" : "text-[var(--dim)]";

  // ---- Trade journal: rows + chart marks (backtest-generated) ---------------
  const tradesQuery = useQuery({ queryKey: ["trades"], queryFn: () => api.listTrades({}) });
  const trades = useMemo(() => tradesQuery.data?.trades ?? [], [tradesQuery.data]);
  const [showTradeMarks, setShowTradeMarks] = useState(true);
  const [showBacktestMarks, setShowBacktestMarks] = useState(true);
  const [showAllMarks, setShowAllMarks] = useState(false);

  const cursorSec = ticks && cursor > 0 ? (ticks.sec[cursor - 1] ?? 0) : -1;

  // Map journal trades onto the visible candles. Intraday views only carry
  // the active trading day, so a mark appears when its entry (or exit) falls
  // on that day; the daily view maps by trading-day index. In replay mode
  // marks after the cursor stay hidden (anti-lookahead) unless the user
  // turns on 顯示全部標記； an exit that exists but is not yet revealed makes
  // the trade render as still open.
  const tradeMarks: TradeMark[] = useMemo(() => {
    if (!showTradeMarks || !ticks || candles.length === 0) return [];
    const marks: TradeMark[] = [];
    const antiLook = viewMode === "replay" && !showAllMarks;
    for (const t of trades) {
      if (t.source === "backtest" && !showBacktestMarks) continue;
      const ep = isoToTradingPos(t.entryTime);
      if (!ep) continue;
      const xp = t.exitTime ? isoToTradingPos(t.exitTime) : null;
      const closedLabel = `${fmtSigned(t.grossPnlPoints ?? 0)}點 ${fmtSigned(Math.round(t.netPnlTwd ?? 0))}元`;
      if (tf === "D") {
        const findIdx = (date: string) => {
          const di = days.findIndex((d) => d.date === date);
          return di >= 0 ? candles.findIndex((c) => c.start === di) : -1;
        };
        const eIdx = findIdx(ep.date);
        const entry =
          eIdx >= 0 && !(antiLook && ep.date === activeDate && ep.sec > cursorSec)
            ? { idx: eIdx, price: t.entryPrice, side: t.side }
            : null;
        let exit: { idx: number; price: number } | null = null;
        let open = t.exitTime == null;
        if (xp && t.exitPrice != null) {
          const xIdx = findIdx(xp.date);
          const hidden =
            antiLook && (xp.date > (activeDate ?? "") || (xp.date === activeDate && xp.sec > cursorSec));
          if (xIdx >= 0 && !hidden) {
            exit = { idx: xIdx, price: t.exitPrice };
            open = false;
          } else if (xIdx >= 0 && hidden) {
            open = true; // exited later than the replay cursor: still open here
          } else {
            open = false; // exited on a day outside this view
          }
        }
        if (!entry && !exit) continue;
        marks.push({ entry, exit, label: open ? (entry ? "未平倉" : null) : closedLabel, open });
      } else {
        let entry: TradeMark["entry"] = null;
        let skip = false;
        if (ep.date === activeDate && !(mode === "day" && ep.sec < DAY_START)) {
          const idx = candles.findIndex((c) => c.start === bucketStart(ep.sec, tf));
          if (idx >= 0) {
            if (antiLook && ep.sec > cursorSec) skip = true;
            else entry = { idx, price: t.entryPrice, side: t.side };
          }
        }
        if (skip) continue;
        let exit: TradeMark["exit"] = null;
        let open = t.exitTime == null;
        if (xp && t.exitPrice != null) {
          if (xp.date === activeDate && !(mode === "day" && xp.sec < DAY_START)) {
            const idx = candles.findIndex((c) => c.start === bucketStart(xp.sec, tf));
            if (idx >= 0) {
              if (antiLook && xp.sec > cursorSec) open = true;
              else {
                exit = { idx, price: t.exitPrice };
                open = false;
              }
            }
          } else if (xp.date !== activeDate) {
            open = false; // exited on another trading day
          }
        }
        if (!entry && !exit) continue;
        marks.push({ entry, exit, label: open ? (entry ? "未平倉" : null) : closedLabel, open });
      }
    }
    return marks;
  }, [showTradeMarks, showBacktestMarks, ticks, candles, trades, tf, days, activeDate, mode, viewMode, showAllMarks, cursorSec]);

  const hoverIdx = hover ?? candles.length - 1;
  const hoverCandle = hoverIdx >= 0 ? candles[hoverIdx] : undefined;
  const hoverPrevClose =
    hoverIdx > 0
      ? candles[hoverIdx - 1]?.close
      : hoverIdx === 0
        ? tf === "D"
          ? selectedIdx > 0
            ? days[selectedIdx - 1]?.close
            : undefined
          : prevClose
        : undefined;
  const hoverChange =
    hoverCandle && hoverPrevClose != null ? hoverCandle.close - hoverPrevClose : null;

  // Footprint targets the hovered candle, or the latest (forming) one.
  const fpCandle =
    hover != null && hover >= 0 && hover < candles.length
      ? candles[hover]
      : candles[candles.length - 1];
  const fpIsLast =
    fpCandle != null && candles.length > 0 && fpCandle === candles[candles.length - 1];
  const fpTitle = fpCandle
    ? `${tf === "D" ? (days[fpCandle.start]?.date ?? "") : clockOf(fpCandle.start, true)}${fpIsLast && cursor < (ticks?.count ?? 0) ? "（形成中）" : ""}`
    : "";

  const recentTicks = useMemo(() => {
    if (!ticks) return [];
    const rows: { idx: number; sec: number; price: number; vol: number; dir: number }[] = [];
    const from = Math.max(0, cursor - 22);
    for (let i = cursor - 1; i >= from; i--) {
      const price = ticks.price[i] ?? 0;
      const prev = i > 0 ? (ticks.price[i - 1] ?? price) : price;
      rows.push({
        idx: i,
        sec: ticks.sec[i] ?? 0,
        price,
        vol: ticks.vol[i] ?? 0,
        dir: price > prev ? 1 : price < prev ? -1 : 0,
      });
    }
    return rows;
  }, [ticks, cursor]);

  const dayOptions = useMemo(() => {
    const opts: { date: string; label: string; disabled: boolean }[] = days.map((d) => ({
      date: d.date,
      label: `${d.date}（${d.contract}）`,
      disabled: false,
    }));
    for (const m of missing) {
      opts.push({ date: m.date, label: `${m.date}（資料缺失）`, disabled: true });
    }
    for (const f of dataset.data?.failures ?? []) {
      if (!opts.some((o) => o.date === f.date)) {
        opts.push({ date: f.date, label: `${f.date}（載入失敗）`, disabled: true });
      }
    }
    return opts.sort((a, b) => a.date.localeCompare(b.date));
  }, [days, missing, dataset.data]);

  const todayStr = useMemo(
    () => new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Taipei" }),
    [],
  );
  const originText = summary
    ? summary.origin === "github"
      ? "GitHub 快取"
      : summary.origin === "drive"
        ? summary.pendingPush
          ? "Drive（待寫回 GitHub）"
          : "Drive"
        : "初始資料集"
    : null;

  if (dataset.isPending) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center text-[var(--dim)]">
        載入資料集…
      </div>
    );
  }
  if (dataset.error || !dataset.data?.seeded) {
    return (
      <div className="mx-auto max-w-xl px-4 py-16 text-center">
        <p className="text-lg text-[var(--text)]">資料尚未匯入</p>
        <p className="mt-2 text-sm text-[var(--dim)]">
          台指期近月 TICK 資料集（2026-11-12 ~ 2026-12-11）尚未寫入資料庫，請稍後重新整理頁面。
        </p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[1400px] px-3 pb-safe pt-3 text-[var(--text)] sm:px-4">
      {/* Quote strip */}
      <header className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex overflow-hidden rounded border border-[var(--accent)]" role="group" aria-label="顯示模式">
          {(
            [
              { key: "watch", label: "看盤模式" },
              { key: "replay", label: "重播模式" },
            ] as { key: "watch" | "replay"; label: string }[]
          ).map((m) => (
            <button
              key={m.key}
              type="button"
              aria-pressed={viewMode === m.key}
              onClick={() => switchViewMode(m.key)}
              className={`min-h-10 px-3.5 text-sm ${viewMode === m.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"}`}
            >
              {m.label}
            </button>
          ))}
        </div>
        <div className="flex items-baseline gap-2">
          <h1 className="text-lg font-semibold tracking-wide">TX 台指期近月</h1>
          {summary && (
            <span className="rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-xs text-[var(--dim)]">
              合約 {summary.contract}
            </span>
          )}
        </div>
        <label className="flex items-center gap-2 text-sm text-[var(--dim)]">
          交易日
          <select
            aria-label="選擇交易日"
            className="min-h-9 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm text-[var(--text)]"
            value={activeDate ?? ""}
            onChange={(e) => requestDate(e.target.value)}
          >
            {dayOptions.map((o) => (
              <option key={o.date} value={o.date} disabled={o.disabled}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {originText && (
          <span className="rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-0.5 text-xs text-[var(--dim)]">
            資料來源：{originText}
          </span>
        )}
        <label className="flex items-center gap-2 text-sm text-[var(--dim)]">
          載入其他日期
          <input
            type="date"
            aria-label="選擇要載入的日期"
            className="min-h-9 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-sm text-[var(--text)]"
            min="2011-01-01"
            max={todayStr}
            value={pickerDate}
            onChange={(e) => setPickerDate(e.target.value)}
          />
          <button
            type="button"
            disabled={!pickerDate || loadMut.isPending || driveMut.isPending}
            onClick={() => requestDate(pickerDate)}
            className="min-h-9 rounded bg-[var(--accent)] px-3 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-60"
          >
            載入
          </button>
        </label>
        <div className={`flex items-baseline gap-2 ${MONO}`}>
          <span className={`text-2xl font-semibold ${changeColor}`}>
            {live ? fmtPrice(live.last) : "—"}
          </span>
          <span className={`text-sm ${changeColor}`}>
            {change != null ? `${fmtSigned(change)} (${changePct != null ? (changePct > 0 ? "+" : "") + changePct.toFixed(2) : "—"}%)` : "—"}
          </span>
        </div>
        <dl className={`flex flex-wrap gap-x-4 gap-y-1 text-sm ${MONO}`}>
          <div className="flex gap-1">
            <dt className="text-[var(--dim)]">開</dt>
            <dd>{live ? fmtPrice(live.open) : "—"}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-[var(--dim)]">高</dt>
            <dd className="text-[#e8452c]">{live ? fmtPrice(live.high) : "—"}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-[var(--dim)]">低</dt>
            <dd className="text-[#1faa6b]">{live ? fmtPrice(live.low) : "—"}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-[var(--dim)]">目前收</dt>
            <dd>{live ? fmtPrice(live.last) : "—"}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-[var(--dim)]">量</dt>
            <dd>{live ? fmtVol(live.vol) : "—"}</dd>
          </div>
          {prevClose != null && (
            <div className="flex gap-1">
              <dt className="text-[var(--dim)]">昨收</dt>
              <dd>{fmtPrice(prevClose)}</dd>
            </div>
          )}
        </dl>
      </header>

      {/* On-demand load status */}
      {(loadStage || loadFailed) && (
        <section
          className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed"
          aria-label="日期載入狀態"
          aria-live="polite"
        >
          {loadStage && (
            <div className="flex flex-wrap items-center gap-2">
              <RefreshCw size={15} className="animate-spin text-[var(--accent)]" />
              <p className="text-[var(--text)]">{loadMessage}</p>
              {loadStage === "github" && requestedDate && (
                <button
                  type="button"
                  onClick={() => skipToDrive(requestedDate)}
                  className="min-h-9 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--dim)] hover:text-[var(--text)]"
                >
                  跳過 GitHub，直接從 Drive 讀取
                </button>
              )}
            </div>
          )}
          {loadFailed && (
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[#f0b90b]">
                {loadFailed.date} 載入失敗：{loadFailed.reason}
              </p>
              <button
                type="button"
                onClick={() => retryLoad(loadFailed.date, loadFailed.stage)}
                className="flex min-h-9 items-center gap-1.5 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--text)]"
              >
                <RefreshCw size={14} /> 重試
              </button>
              {loadFailed.stage !== "drive" && (
                <button
                  type="button"
                  onClick={() => skipToDrive(loadFailed.date)}
                  className="min-h-9 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--dim)] hover:text-[var(--text)]"
                >
                  直接從 Drive 讀取
                </button>
              )}
            </div>
          )}
        </section>
      )}

      {/* Toolbar */}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="時間刻度">
          {TF_LABELS.map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={tf === t.key}
              onClick={() => setTf(t.key)}
              className={`min-h-9 px-3 text-sm ${tf === t.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"}`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="盤別">
          {(
            [
              { key: "all", label: "全盤" },
              { key: "day", label: "僅日盤" },
            ] as { key: SessionMode; label: string }[]
          ).map((s) => (
            <button
              key={s.key}
              type="button"
              aria-pressed={mode === s.key}
              onClick={() => setMode(s.key)}
              className={`min-h-9 px-3 text-sm ${mode === s.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "bg-[var(--surface)] text-[var(--dim)] hover:text-[var(--text)]"}`}
            >
              {s.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-1" role="group" aria-label="均線">
          {(["ma5", "ma10", "ma20"] as const).map((k, i) => (
            <button
              key={k}
              type="button"
              aria-pressed={maFlags[k]}
              onClick={() => setMaFlags((f) => ({ ...f, [k]: !f[k] }))}
              className={`min-h-9 rounded border px-2 text-xs ${MONO} ${maFlags[k] ? "border-[var(--border)] bg-[var(--surface)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
              style={{ color: maFlags[k] ? ["#f0b90b", "#4cc3ff", "#c586ff"][i] : undefined }}
            >
              {k.toUpperCase()}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="技術指標">
          {(
            [
              { key: "kd", label: "KD" },
              { key: "macd", label: "MACD" },
              { key: "rsi", label: "RSI" },
              { key: "bollinger", label: "布林" },
              { key: "cdp", label: "CDP" },
              { key: "vmc", label: "VuManChu" },
            ] as { key: "kd" | "macd" | "rsi" | "bollinger" | "cdp" | "vmc"; label: string }[]
          ).map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={ind[t.key].enabled}
              aria-label={`指標 ${t.label}`}
              onClick={() =>
                setInd((s) => ({ ...s, [t.key]: { ...s[t.key], enabled: !s[t.key].enabled } }))
              }
              className={`min-h-9 rounded border px-2 text-xs ${ind[t.key].enabled ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
            >
              {t.label}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={ind.fvg.enabled}
            aria-label="指標 FVG"
            onClick={() => setInd((s) => ({ ...s, fvg: { ...s.fvg, enabled: !s.fvg.enabled } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.fvg.enabled ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            FVG
          </button>
          <button
            type="button"
            aria-pressed={ind.ob.enabled}
            aria-label="指標 Order Block"
            onClick={() => setInd((s) => ({ ...s, ob: { ...s.ob, enabled: !s.ob.enabled } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.ob.enabled ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            Order Block
          </button>
          <button
            type="button"
            aria-pressed={ind.dashboard.enabled}
            aria-label="FVG 與 OB 儀表板"
            onClick={() => setInd((s) => ({ ...s, dashboard: { ...s.dashboard, enabled: !s.dashboard.enabled } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.dashboard.enabled ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            儀表板
          </button>
          <button
            type="button"
            aria-pressed={ind.alerts.enabled}
            aria-label="新 FVG 與 OB 警報"
            onClick={() => setInd((s) => ({ ...s, alerts: { ...s.alerts, enabled: !s.alerts.enabled } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.alerts.enabled ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            警報
          </button>
          <button
            type="button"
            aria-pressed={ind.flow.delta}
            aria-label="訂單流 Delta 副圖"
            onClick={() => setInd((s) => ({ ...s, flow: { ...s.flow, delta: !s.flow.delta } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.flow.delta ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            訂單流Δ
          </button>
          <button
            type="button"
            aria-pressed={ind.fp.enabled}
            aria-label="Footprint 量價分布面板"
            onClick={() => setInd((s) => ({ ...s, fp: { ...s.fp, enabled: !s.fp.enabled } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.fp.enabled ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            Footprint
          </button>
          <button
            type="button"
            aria-pressed={ind.flow.big}
            aria-label="大單標記"
            onClick={() => setInd((s) => ({ ...s, flow: { ...s.flow, big: !s.flow.big } }))}
            className={`min-h-9 rounded border px-2 text-xs ${ind.flow.big ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            大單
          </button>
          <button
            type="button"
            aria-expanded={showParams}
            aria-label="指標參數設定"
            onClick={() => setShowParams((v) => !v)}
            className="min-h-9 rounded border border-[var(--border)] bg-[var(--surface)] px-2 text-xs text-[var(--dim)] hover:text-[var(--text)]"
          >
            參數 {showParams ? "▴" : "▾"}
          </button>
        </div>
        <span className="text-xs text-[var(--dim)]">K 棒時間為該棒起始時間</span>
      </div>

      {/* Indicator parameters */}
      {showParams && (
        <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-xs text-[var(--dim)]">
          {ind.kd.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">KD</legend>
              <NumField label="RSV期" value={ind.kd.rsv} min={2} max={60} onChange={(v) => setInd((s) => ({ ...s, kd: { ...s.kd, rsv: v } }))} />
              <NumField label="K平滑" value={ind.kd.kSmooth} min={1} max={20} onChange={(v) => setInd((s) => ({ ...s, kd: { ...s.kd, kSmooth: v } }))} />
              <NumField label="D平滑" value={ind.kd.dSmooth} min={1} max={20} onChange={(v) => setInd((s) => ({ ...s, kd: { ...s.kd, dSmooth: v } }))} />
            </fieldset>
          )}
          {ind.macd.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">MACD</legend>
              <NumField label="快" value={ind.macd.fast} min={2} max={60} onChange={(v) => setInd((s) => ({ ...s, macd: { ...s.macd, fast: v } }))} />
              <NumField label="慢" value={ind.macd.slow} min={3} max={120} onChange={(v) => setInd((s) => ({ ...s, macd: { ...s.macd, slow: v } }))} />
              <NumField label="訊號" value={ind.macd.signal} min={2} max={60} onChange={(v) => setInd((s) => ({ ...s, macd: { ...s.macd, signal: v } }))} />
            </fieldset>
          )}
          {ind.rsi.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">RSI</legend>
              <NumField label="期數" value={ind.rsi.period} min={2} max={60} onChange={(v) => setInd((s) => ({ ...s, rsi: { ...s.rsi, period: v } }))} />
            </fieldset>
          )}
          {ind.bollinger.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">布林</legend>
              <NumField label="期數" value={ind.bollinger.period} min={2} max={120} onChange={(v) => setInd((s) => ({ ...s, bollinger: { ...s.bollinger, period: v } }))} />
              <NumField label="倍數" value={ind.bollinger.mult} min={0.5} max={5} step={0.1} onChange={(v) => setInd((s) => ({ ...s, bollinger: { ...s.bollinger, mult: v } }))} />
            </fieldset>
          )}
          {ind.vmc.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">VuManChu</legend>
              <NumField label="Swing期" value={ind.vmc.period} min={2} max={120} onChange={(v) => setInd((s) => ({ ...s, vmc: { ...s.vmc, period: v } }))} />
              <NumField label="倍數" value={ind.vmc.mult} min={0.5} max={10} step={0.1} onChange={(v) => setInd((s) => ({ ...s, vmc: { ...s.vmc, mult: v } }))} />
            </fieldset>
          )}
          {ind.fvg.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">FVG</legend>
              <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="FVG 最小缺口過濾模式">
                {(
                  [
                    { key: "points", label: "點數" },
                    { key: "atr", label: "ATR倍數" },
                  ] as { key: "points" | "atr"; label: string }[]
                ).map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    aria-pressed={ind.fvg.filterMode === m.key}
                    onClick={() => setInd((s) => ({ ...s, fvg: { ...s.fvg, filterMode: m.key } }))}
                    className={`min-h-8 px-2 ${ind.fvg.filterMode === m.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
              {ind.fvg.filterMode === "points" ? (
                <NumField label="最小缺口(點)" value={ind.fvg.minGap} min={1} max={200} onChange={(v) => setInd((s) => ({ ...s, fvg: { ...s.fvg, minGap: v } }))} />
              ) : (
                <>
                  <NumField label="最小缺口(xATR)" value={ind.fvg.atrMult} min={0.05} max={5} step={0.05} onChange={(v) => setInd((s) => ({ ...s, fvg: { ...s.fvg, atrMult: v } }))} />
                  <NumField label="ATR期" value={ind.fvg.atrPeriod} min={2} max={60} onChange={(v) => setInd((s) => ({ ...s, fvg: { ...s.fvg, atrPeriod: v } }))} />
                </>
              )}
              <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="FVG 回補判定模式">
                {(
                  [
                    { key: "touch", label: "觸及/穿越" },
                    { key: "close", label: "收盤穿越" },
                  ] as { key: "touch" | "close"; label: string }[]
                ).map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    aria-pressed={ind.fvg.mitigation === m.key}
                    onClick={() => setInd((s) => ({ ...s, fvg: { ...s.fvg, mitigation: m.key } }))}
                    className={`min-h-8 px-2 ${ind.fvg.mitigation === m.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
                  >
                    回補:{m.label}
                  </button>
                ))}
              </div>
              <NumField label="最大存活(根,FVG/OB共通)" value={ind.fvg.maxAge} min={0} max={2000} onChange={(v) => setInd((s) => ({ ...s, fvg: { ...s.fvg, maxAge: v } }))} />
              <NumField label="最多區間" value={ind.fvg.maxZones} min={1} max={100} onChange={(v) => setInd((s) => ({ ...s, fvg: { ...s.fvg, maxZones: v } }))} />
              <button
                type="button"
                aria-pressed={ind.fvg.showFilled}
                onClick={() => setInd((s) => ({ ...s, fvg: { ...s.fvg, showFilled: !s.fvg.showFilled } }))}
                className={`min-h-8 rounded border px-2 ${ind.fvg.showFilled ? "border-[var(--accent)] text-[var(--text)]" : "border-[var(--border)] opacity-60"}`}
              >
                顯示已回補
              </button>
            </fieldset>
          )}
          {ind.ob.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">Order Block</legend>
              <NumField label="ATR期" value={ind.ob.atrPeriod} min={2} max={60} onChange={(v) => setInd((s) => ({ ...s, ob: { ...s.ob, atrPeriod: v } }))} />
              <NumField label="Displacement(xATR)" value={ind.ob.dispMult} min={0.2} max={5} step={0.1} onChange={(v) => setInd((s) => ({ ...s, ob: { ...s.ob, dispMult: v } }))} />
              <NumField label="Lookback(根)" value={ind.ob.lookback} min={1} max={50} onChange={(v) => setInd((s) => ({ ...s, ob: { ...s.ob, lookback: v } }))} />
              <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="OB 回補判定模式">
                {(
                  [
                    { key: "close", label: "收盤穿越" },
                    { key: "touch", label: "觸及/穿越" },
                  ] as { key: "close" | "touch"; label: string }[]
                ).map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    aria-pressed={ind.ob.mitigation === m.key}
                    onClick={() => setInd((s) => ({ ...s, ob: { ...s.ob, mitigation: m.key } }))}
                    className={`min-h-8 px-2 ${ind.ob.mitigation === m.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
                  >
                    回補:{m.label}
                  </button>
                ))}
              </div>
              <NumField label="最多區間" value={ind.ob.maxZones} min={1} max={100} onChange={(v) => setInd((s) => ({ ...s, ob: { ...s.ob, maxZones: v } }))} />
              <button
                type="button"
                aria-pressed={ind.ob.showFilled}
                onClick={() => setInd((s) => ({ ...s, ob: { ...s.ob, showFilled: !s.ob.showFilled } }))}
                className={`min-h-8 rounded border px-2 ${ind.ob.showFilled ? "border-[var(--accent)] text-[var(--text)]" : "border-[var(--border)] opacity-60"}`}
              >
                顯示已回補
              </button>
            </fieldset>
          )}
          {ind.dashboard.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">儀表板</legend>
              <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="儀表板位置">
                {(
                  [
                    { key: "tr", label: "右上" },
                    { key: "tl", label: "左上" },
                    { key: "br", label: "右下" },
                    { key: "bl", label: "左下" },
                  ] as { key: DashboardPos; label: string }[]
                ).map((p) => (
                  <button
                    key={p.key}
                    type="button"
                    aria-pressed={ind.dashboard.position === p.key}
                    onClick={() => setInd((s) => ({ ...s, dashboard: { ...s.dashboard, position: p.key } }))}
                    className={`min-h-8 px-2 ${ind.dashboard.position === p.key ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "text-[var(--dim)]"}`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </fieldset>
          )}
          {(ind.flow.delta || ind.flow.big) && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">訂單流</legend>
              <NumField label="大單門檻(口)" value={ind.flow.bigThreshold} min={1} max={2000} onChange={(v) => setInd((s) => ({ ...s, flow: { ...s.flow, bigThreshold: v } }))} />
            </fieldset>
          )}
          {ind.fp.enabled && (
            <fieldset className="flex flex-wrap items-center gap-2">
              <legend className="float-left mr-2 font-semibold text-[var(--text)]">Footprint</legend>
              <NumField label="價格分組(點)" value={ind.fp.step} min={1} max={50} onChange={(v) => setInd((s) => ({ ...s, fp: { ...s.fp, step: v } }))} />
              <NumField label="失衡比例" value={ind.fp.imbalance} min={1.5} max={10} step={0.5} onChange={(v) => setInd((s) => ({ ...s, fp: { ...s.fp, imbalance: v } }))} />
            </fieldset>
          )}
          <span className="w-full">參數修改即時重算，設定會保存在此裝置。CDP 無參數（由前一交易日高／低／收計算）。訂單流（Delta／Footprint／大單方向）為 tick rule 估算，非真實委託簿資料。</span>
        </div>
      )}

      {/* Order-flow estimate disclaimer (shown whenever any flow feature is on) */}
      {(ind.flow.delta || ind.flow.big || ind.fp.enabled) && (
        <p className="mt-2 rounded border border-[#f0b90b]/50 bg-[var(--surface)] px-2.5 py-1.5 text-xs leading-relaxed text-[#f0b90b]">
          訂單流為 tick rule 估算，非真實委託簿資料：來源 TICK 只有成交時間／價格／量，沒有買賣報價與委託簿，
          主動買／賣以漲跌 tick 推定（漲 tick＝主動買、跌 tick＝主動賣、平盤沿用前一筆方向、當日第一筆中性量各半），
          Delta／CVD／Footprint／大單方向皆為估算值。
        </p>
      )}

      {/* Hover / last candle info strip */}
      <div className={`mt-3 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--dim)] ${MONO}`} aria-live="off">
        {hoverCandle ? (
          <>
            <span className="text-[var(--text)]">
              {tf === "D" ? (days[hoverCandle.start]?.date ?? "") : clockOf(hoverCandle.start, true)}
            </span>
            <span>開 {fmtPrice(hoverCandle.open)}</span>
            <span>高 {fmtPrice(hoverCandle.high)}</span>
            <span>低 {fmtPrice(hoverCandle.low)}</span>
            <span>收 {fmtPrice(hoverCandle.close)}</span>
            <span>量 {fmtVol(hoverCandle.vol)}</span>
            <span className={hoverChange == null ? "" : hoverChange > 0 ? "text-[#e8452c]" : hoverChange < 0 ? "text-[#1faa6b]" : ""}>
              漲跌 {hoverChange != null ? fmtSigned(hoverChange) : "—"}
            </span>
          </>
        ) : (
          <span>尚無 K 棒</span>
        )}
      </div>

      {/* Indicator values at the crosshair (or latest candle) */}
      {(ind.kd.enabled || ind.macd.enabled || ind.rsi.enabled || ind.bollinger.enabled || ind.cdp.enabled || ind.vmc.enabled || ind.flow.delta || ind.fvg.enabled || ind.ob.enabled) && hoverCandle && (
        <div className={`mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-xs text-[var(--dim)] ${MONO}`} aria-label="指標數值">
          {ind.kd.enabled && (
            <span>
              <span className="text-[#f0b90b]">K {fmt1(indicators.kd?.k[hoverIdx])}</span>{" "}
              <span className="text-[#4cc3ff]">D {fmt1(indicators.kd?.d[hoverIdx])}</span>
            </span>
          )}
          {ind.macd.enabled && (
            <span>
              MACD DIF {fmt1(indicators.macd?.dif[hoverIdx])}／訊號 {fmt1(indicators.macd?.signal[hoverIdx])}／柱{" "}
              <span className={(indicators.macd?.hist[hoverIdx] ?? 0) >= 0 ? "text-[#e8452c]" : "text-[#1faa6b]"}>
                {fmt1(indicators.macd?.hist[hoverIdx])}
              </span>
            </span>
          )}
          {ind.rsi.enabled && <span className="text-[#c586ff]">RSI {fmt1(indicators.rsi?.[hoverIdx])}</span>}
          {ind.bollinger.enabled && (
            <span>
              布林 上 {indicators.bollinger?.upper[hoverIdx] != null ? fmtPrice(indicators.bollinger.upper[hoverIdx] ?? 0) : "—"}／中{" "}
              {indicators.bollinger?.mid[hoverIdx] != null ? fmtPrice(indicators.bollinger.mid[hoverIdx] ?? 0) : "—"}／下{" "}
              {indicators.bollinger?.lower[hoverIdx] != null ? fmtPrice(indicators.bollinger.lower[hoverIdx] ?? 0) : "—"}
            </span>
          )}
          {ind.cdp.enabled &&
            (indicators.cdp?.[hoverIdx] ? (
              <span>
                CDP AH {fmtPrice(indicators.cdp[hoverIdx]?.ah ?? 0)}／NH {fmtPrice(indicators.cdp[hoverIdx]?.nh ?? 0)}／CDP{" "}
                {fmtPrice(indicators.cdp[hoverIdx]?.cdp ?? 0)}／NL {fmtPrice(indicators.cdp[hoverIdx]?.nl ?? 0)}／AL{" "}
                {fmtPrice(indicators.cdp[hoverIdx]?.al ?? 0)}
              </span>
            ) : (
              <span>CDP：無前一交易日資料，不顯示</span>
            ))}
          {ind.vmc.enabled && (
            <span>
              VuManChu filt{" "}
              {indicators.vmc?.filt[hoverIdx] != null ? fmtPrice(indicators.vmc.filt[hoverIdx] ?? 0) : "—"}
              {indicators.vmc?.signals[hoverIdx] === "buy" && <span className="text-[#05ff9b]">（Buy{indicators.formingLast && hoverIdx === candles.length - 1 ? "・未確認" : ""}）</span>}
              {indicators.vmc?.signals[hoverIdx] === "sell" && <span className="text-[#ff0583]">（Sell{indicators.formingLast && hoverIdx === candles.length - 1 ? "・未確認" : ""}）</span>}
            </span>
          )}
          {ind.flow.delta &&
            (indicators.flow ? (
              <span>
                訂單流Δ{" "}
                <span className={(indicators.flow.delta[hoverIdx] ?? 0) > 0 ? "text-[#e8452c]" : (indicators.flow.delta[hoverIdx] ?? 0) < 0 ? "text-[#1faa6b]" : ""}>
                  {indicators.flow.delta[hoverIdx] != null ? fmtSigned(indicators.flow.delta[hoverIdx] ?? 0) : "—"}
                </span>
                ／買 {indicators.flow.buy[hoverIdx] != null ? fmtVol(indicators.flow.buy[hoverIdx] ?? 0) : "—"}
                ／賣 {indicators.flow.sell[hoverIdx] != null ? fmtVol(indicators.flow.sell[hoverIdx] ?? 0) : "—"}
                ／CVD {indicators.flow.cvd[hoverIdx] != null ? fmtSigned(indicators.flow.cvd[hoverIdx] ?? 0) : "—"}
                （估算）
              </span>
            ) : (
              <span>訂單流Δ：此 K 棒無 tick 估算資料</span>
            ))}
          {ind.fvg.enabled && (
            <span>
              FVG 顯示中 {indicators.fvg?.length ?? 0} 個區間
              {indicators.fvg?.some((z) => z.provisional) ? "（含未收 K 暫定）" : ""}
            </span>
          )}
          {ind.ob.enabled && (
            <span>
              OB 顯示中 {indicators.ob?.length ?? 0} 個區間
              {indicators.ob?.some((z) => z.provisional) ? "（含未收 K 暫定）" : ""}
            </span>
          )}
        </div>
      )}

      {/* Trade marks (manual trading retired: marks come from the Swing backtest) */}
      <div className="mt-3 flex flex-wrap items-center gap-2" aria-label="交易標記">
        <button
          type="button"
          aria-pressed={showTradeMarks}
          onClick={() => setShowTradeMarks((v) => !v)}
          className={`min-h-9 rounded border px-2 text-xs ${showTradeMarks ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
        >
          交易標記
        </button>
        <button
          type="button"
          aria-pressed={showBacktestMarks}
          onClick={() => setShowBacktestMarks((v) => !v)}
          className={`min-h-9 rounded border px-2 text-xs ${showBacktestMarks ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
        >
          回測標記
        </button>
        {viewMode === "replay" && (
          <button
            type="button"
            aria-pressed={showAllMarks}
            onClick={() => setShowAllMarks((v) => !v)}
            className={`min-h-9 rounded border px-2 text-xs ${showAllMarks ? "border-[var(--accent)] bg-[var(--surface)] font-semibold text-[var(--text)]" : "border-[var(--border)] bg-transparent text-[var(--dim)] opacity-60"}`}
          >
            顯示全部標記（重播防偷看已關）
          </button>
        )}
        <span className="text-xs text-[var(--dim)]">標記來源：Swing 訊號回測（開啟頁面自動執行產生），不再提供手動記錄。</span>
      </div>

      {/* Chart */}
      <div className="mt-1">
        {dayQuery.isPending || !ticks ? (
          <div className="flex h-[46vh] min-h-[300px] items-center justify-center rounded-md border border-[var(--border)] text-[var(--dim)]">
            載入 {activeDate} TICK 資料…
          </div>
        ) : (
          <Chart
            key={`${activeDate}|${tf}|${mode}`}
            candles={candles}
            labels={labels}
            hover={hover}
            onHover={setHover}
            ma={maFlags}
            lastPrice={live && tf !== "D" ? live.last : null}
            separator={separator}
            initialVisible={INITIAL_VISIBLE[tf]}
            indicators={indicators}
            tradeMarks={tradeMarks}
          />
        )}
      </div>

      {/* Replay transport (replay mode only; watch mode shows the full day) */}
      {viewMode === "replay" && (
      <section className="mt-3 rounded-md border border-[var(--border)] bg-[var(--surface)] p-3" aria-label="TICK 回放控制">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={togglePlay}
            aria-label={playing ? "暫停回放" : "播放回放"}
            className="flex min-h-10 min-w-10 items-center justify-center rounded bg-[var(--accent)] px-3 font-semibold text-[var(--on-accent)]"
          >
            {playing ? <Pause size={18} /> : <Play size={18} />}
            <span className="ml-1 text-sm">{playing ? "暫停" : cursor >= (ticks?.count ?? 0) && cursor > 0 ? "重播" : "播放"}</span>
          </button>
          <button
            type="button"
            onClick={stepTick}
            className="flex min-h-10 items-center gap-1 rounded border border-[var(--border)] px-2 text-sm text-[var(--dim)] hover:text-[var(--text)]"
          >
            <StepForward size={16} /> 逐筆
          </button>
          <button
            type="button"
            onClick={nextMinute}
            className="flex min-h-10 items-center gap-1 rounded border border-[var(--border)] px-2 text-sm text-[var(--dim)] hover:text-[var(--text)]"
          >
            <SkipForward size={16} /> 下一分鐘
          </button>
          <div className="flex overflow-hidden rounded border border-[var(--border)]" role="group" aria-label="回放速度">
            {SPEEDS.map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={speed === s}
                onClick={() => setSpeed(s)}
                className={`min-h-10 px-2.5 text-sm ${MONO} ${speed === s ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]" : "text-[var(--dim)] hover:text-[var(--text)]"}`}
              >
                x{s}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={() => jumpToSec(0)}
              className="flex min-h-10 items-center gap-1 rounded border border-[var(--border)] px-2 text-sm text-[var(--dim)] hover:text-[var(--text)]"
            >
              <SkipBack size={16} /> 夜盤開盤
            </button>
            <button
              type="button"
              onClick={() => jumpToSec(DAY_START)}
              className="min-h-10 rounded border border-[var(--border)] px-2 text-sm text-[var(--dim)] hover:text-[var(--text)]"
            >
              日盤開盤
            </button>
            <button
              type="button"
              onClick={() => {
                setPlaying(false);
                if (ticks) seek(ticks.count);
              }}
              className="min-h-10 rounded border border-[var(--border)] px-2 text-sm text-[var(--dim)] hover:text-[var(--text)]"
            >
              收盤
            </button>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <input
            type="range"
            aria-label="回放進度"
            className="min-w-[180px] flex-1 accent-[#f0b90b]"
            min={0}
            max={ticks?.count ?? 0}
            value={cursor}
            onChange={(e) => {
              setPlaying(false);
              seek(Number(e.target.value));
            }}
          />
          <div className={`flex flex-wrap gap-x-4 text-sm ${MONO}`}>
            <span>
              時間{" "}
              <span className="text-[var(--accent)]">
                {live ? clockOf(live.sec, true) : "15:00:00"}
              </span>
            </span>
            <span>
              Tick {cursor.toLocaleString("en-US")} / {(ticks?.count ?? 0).toLocaleString("en-US")}
            </span>
            <span>累計量 {live ? fmtVol(live.vol) : "0"}</span>
          </div>
        </div>
      </section>
      )}

      {/* Zone alert toasts (replay mode, alerts enabled) */}
      {zoneAlerts.length > 0 && (
        <div className="fixed right-3 top-3 z-50 flex w-[calc(100vw-24px)] max-w-xs flex-col gap-2" aria-live="polite" aria-label="區間警報">
          {zoneAlerts.map((a) => (
            <div
              key={a.id}
              className="flex items-start justify-between gap-2 rounded-md border border-[var(--accent)] bg-[var(--surface)] px-3 py-2 text-sm shadow-lg"
            >
              <p>{a.text}</p>
              <button
                type="button"
                aria-label="關閉警報"
                onClick={() => setZoneAlerts((xs) => xs.filter((x) => x.id !== a.id))}
                className="min-h-8 shrink-0 px-1 text-[var(--dim)] hover:text-[var(--text)]"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Backtest report (auto-run results; settings block removed) */}
      <div className="mt-3">
        <BacktestPanel
          days={days.map((d) => ({ date: d.date, contract: d.contract }))}
          missing={missing}
          storedTrades={trades}
          tradesReady={tradesQuery.isSuccess}
        />
      </div>

      {/* Trade journal */}
      <div className="mt-3">
        <TradeJournal trades={trades} markPrice={live?.last ?? null} />
      </div>

      {/* Recent trades + data notes */}
      <div className="mt-3 grid gap-3 pb-6 lg:grid-cols-[1fr_380px]">
        <div className="flex flex-col gap-3">
        <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3" aria-label="最近成交明細">
          <h2 className="text-sm font-semibold text-[var(--dim)]">最近成交明細</h2>
          {recentTicks.length === 0 ? (
            <p className="mt-2 text-sm text-[var(--dim)]">尚無成交 — 回放尚未開始。</p>
          ) : (
            <table className={`mt-2 w-full text-sm ${MONO}`}>
              <thead>
                <tr className="text-left text-xs text-[var(--dim)]">
                  <th className="py-1 pr-2 font-normal">時間</th>
                  <th className="py-1 pr-2 font-normal">價格</th>
                  <th className="py-1 font-normal">量</th>
                </tr>
              </thead>
              <tbody>
                {recentTicks.map((t) => (
                  <tr key={t.idx} className="border-t border-[var(--border)]">
                    <td className="py-1 pr-2 text-[var(--dim)]">{clockOf(t.sec, true)}</td>
                    <td className={`py-1 pr-2 ${t.dir > 0 ? "text-[#e8452c]" : t.dir < 0 ? "text-[#1faa6b]" : ""}`}>
                      {fmtPrice(t.price)}
                    </td>
                    <td className="py-1">{fmtVol(t.vol)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>

        {ind.fp.enabled && (
          <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3" aria-label="Footprint 量價分布">
            <h2 className="text-sm font-semibold text-[var(--dim)]">Footprint 量價分布（tick rule 估算）</h2>
            {ticks && sides ? (
              <FootprintPanel
                ticks={ticks}
                sides={sides}
                candle={fpCandle}
                title={fpTitle}
                step={ind.fp.step}
                imbalance={ind.fp.imbalance}
              />
            ) : (
              <p className="mt-2 text-sm text-[var(--dim)]">載入 tick 資料中…</p>
            )}
            <p className="mt-2 text-xs leading-relaxed text-[var(--dim)]">
              移動十字游標可查看任一 K 棒的量價分布；未指定時顯示最新（形成中）K 棒。
              每階左為估算賣量、右為估算買量，POC 為該棒最大量價格階，單階買／賣量達另一方 {ind.fp.imbalance} 倍以上視為失衡並高亮。
              買／賣量為 tick rule 估算，非真實委託簿資料。
            </p>
          </section>
        )}
        </div>

        <div className="flex flex-col gap-3">
        <CachePanel onRetry={retryLoad} />

        <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed text-[var(--dim)]" aria-label="資料說明">
          <h2 className="text-sm font-semibold text-[var(--text)]">資料說明</h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5">
            <li>來源：{dataset.data.source}（期交所每日 TICK 檔案 Daily_YYYY_MM_DD.zip）。快取範圍 {days[0]?.date} ~ {days[days.length - 1]?.date}，共 {days.length} 個交易日、{(dataset.data.totalTicks ?? 0).toLocaleString("en-US")} 筆 TX 近月 tick。</li>
            <li>按需載入（已取消每日自動同步）：用日期選擇器選到未讀過的日期時才載入，順序為本地快取 → GitHub 資料快取（public repo b10036337/taifex-tx-chart 的 data/tx，伺服器直接讀取）→ Google Drive 下載解析；從 Drive 讀入的日期會標記「待寫回 GitHub」（見「資料快取」面板）。非交易日（404 假檔）與損壞檔會記錄失敗原因並快取，按「重試」才會重新下載。</li>
            <li>近月判定：每日取商品代號 TX、到期月份不含「/」的單月合約（排除價差組合），以當日成交量最大者為近月；2026-11-19 起由 202611 換月為 202612。</li>
            <li>成交量：原始檔案成交數量為買賣合計（B+S），圖中量為除以 2 後的口數。</li>
            <li>交易日定義：前一曆日 15:00 夜盤開盤 → 當日 05:00 收盤；08:45 ~ 13:45 為日盤。05:00 與 13:45 的收盤 tick 併入該盤最後一根分鐘 K。</li>
            <li>60K 依盤別對齊：夜盤 15:00、16:00、…、04:00；日盤 08:45、09:45、10:45、11:45、12:45。1K／5K 依時鐘對齊（夜盤自 15:00、日盤自 08:45 起算）。</li>
            <li>技術指標（KD／MACD／RSI／布林／CDP／VuManChu）以目前時間刻度與盤別的 K 棒計算，只使用回放游標以前的資料（含前一交易日 K 棒暖機），不偷看未來；形成中 K 棒的指標值隨 tick 即時變動，VuManChu 未收 K 的 Buy／Sell 標籤以空心半透明表示未確認。</li>
            <li>FVG（Fair Value Gap）以三根 K 定義：多頭 FVG＝第 3 根低點高於第 1 根高點，區間為 [第 1 根高點, 第 3 根低點]（藍色）；空頭 FVG＝第 3 根高點低於第 1 根低點，區間為 [第 3 根高點, 第 1 根低點]（橘色），避免與台股紅漲綠跌混淆。區間自形成處向右延伸：價格觸及區間為部分回補（方框變淡、虛線邊框），穿越遠端邊緣為完全回補（預設不顯示，可在參數開啟「顯示已回補」）。預設只顯示缺口 ≥ 5 點、最近 20 個未完全回補區間；回放時第 3 根 K 未收盤前的 FVG 為暫定（虛線半透明），收 K 後才確認。</li>
            <li>Order Block（訂單塊，displacement 型，對齊 TradingView「FVG + Order Block Toolkit [ForexCracked]」）：當一根 K 的實體 |收−開| 大於 Displacement × ATR（預設 1.0 × ATR14）時觸發，往回 Lookback（預設 10 根）內找移動前最後一根反向 K（多頭位移找最後一根下跌 K、空頭找最後一根上漲 K），以該 K 的高／低點為 OB 區間；找不到反向 K 則不建立，同一根來源 K 不重複建立同方向 OB。畫法與 FVG 區隔：OB 為粗邊框＋淡填充的方塊（標籤 Bull OB／Bear OB），FVG 為柔和填充。OB 回補判定預設為「收盤穿越」（收盤價穿越區間遠端才算回補，Toolkit 模式），FVG 預設維持「觸及／穿越」，兩者皆可在參數切換。FVG 最小缺口可切換為 ATR 倍數過濾（預設 0.1 × ATR14；預設仍為點數模式）。FVG 與 OB 共用 Max zone age（預設 200 根 K，0＝不限）：區間存活超過上限即移除。displacement K 未收盤前 OB 為暫定（虛線半透明），收 K 才確認。</li>
            <li>儀表板（主圖角落，位置可選四角、預設右上，可收合）：即時顯示未回補的 Bull FVG／Bear FVG／Bull OB／Bear OB 數量與總數，計數與圖上實際繪製的未回補區間一致，只計已確認（已收 K）區間，隨刻度／日期／重播游標更新。警報（預設關）：僅重播模式下，新 FVG 或新 OB 確認形成時以畫面內 toast 提示（時間、類型、區間價格），不要求瀏覽器通知權限；看盤模式不跳警報。</li>
            <li>訂單流為 tick rule 估算，非真實委託簿資料：來源 TICK 只有成交時間／價格／量，沒有買賣報價（bid/ask）與委託簿，無法得知真實主動買賣方。估算規則：成交價高於前一筆＝主動買、低於＝主動賣、相同＝沿用前一筆方向、當日第一筆為中性（量各半）。Delta＝每根 K 的估算主動買量 − 主動賣量（正紅負綠）；CVD 為 Delta 的連續累計，跨入前一交易日連續計算（與其他指標相同含前日暖機；無前日資料時自當日夜盤開盤起算）。</li>
            <li>Footprint 顯示游標所指（或最新／形成中）K 棒的量價分布：價格以參數設定分組（預設 5 點一階），每階左為估算賣量、右為估算買量，POC 為最大量價格階，單階買或賣量達另一方 3 倍（可調）視為失衡並高亮。大單標記：單筆成交量 ≥ 門檻（預設 50 口）的 tick 在主圖成交價位置打點（估算買方紅、賣方綠，點大小隨量），回放時只顯示游標以前的大單。</li>
            <li>交易紀錄流水帳：手動記錄已停用，紀錄由 Swing 訊號回測自動產生（來源＝回測）；流水帳為空時，開啟頁面會自動在伺服器端以預設參數（5K／全盤／Period 20 × Multiplier 3.5／1 口／滑價 1 點／每日收盤平倉）跑完一次並寫入，報告直接顯示。每筆交易（方向／口數／進出場時間與價格／合約／備註／來源）存於伺服器資料庫，損益由伺服器統一計算——毛損益點數＝方向 ×（出場 − 進場）× 口數，金額＝點數 × 每點價值（台指期 NT$200）；手續費＝每邊每口費用 × 口數 × 2（預設每邊 50 元）；期交稅＝（進場＋出場成交金額）× 稅率，成交金額＝價格 × 每點價值 × 口數，稅率 0.002%（十萬分之二），進出場各課一次；淨損益＝毛損益 − 手續費 − 期交稅。圖上標記：多單進場為紅色上三角（K 棒下方）、空單進場為綠色下三角（上方），出場為黃色圈叉，進出場以虛線連接並標註淨損益點數／金額；只顯示目前檢視日期範圍內的交易，重播模式預設只顯示游標時間以前的標記（可切換顯示全部）。流水帳支援 CSV 匯出（全部／僅回測）。</li>
            <li>CDP 以前一交易日的高／低／收計算（CDP=(H+L+2C)/4，另有 AH／NH／NL／AL 四檔）；資料第一日（2026-11-12）無前日資料，不畫 CDP。日K刻度的 CDP 以日K本身的前一日高低收計算。</li>
            <li>
              VuManChu Swing Free 來源：{" "}
              <a
                href="https://www.tradingview.com/script/q23anHmP-VuManChu-Swing-Free/"
                target="_blank"
                rel="noreferrer"
                className="underline"
              >
                TradingView 腳本頁
              </a>
              。該腳本本質為 DonovanWall 的舊版 Range Filter（MPL 開源），VuManChu 以「VuManChu Swing」之名發布；此處依原邏輯實作（Swing Period 20、Multiplier 3.5、Source=Close）。
            </li>
            {missing.map((m) => (
              <li key={m.date} className="text-[#f0b90b]">
                {m.date} 資料缺失：{m.reason}。該日不產生 K 棒，亦不補值。
              </li>
            ))}
          </ul>
        </section>
        </div>
      </div>
    </div>
  );
}
