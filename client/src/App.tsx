import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
Pause,
Play,
SkipBack,
SkipForward,
StepForward,
} from "lucide-react";
import { api, type ApiResponse } from "./api";
import { Chart, type IndicatorData, type MaFlags } from "./components/Chart";
import {
aggregateIntraday,
bollinger,
clockOf,
computeCDP,
countUpToSec,
DAY_END,
DAY_START,
decodeTicks,
firstIndexAtOrAfter,
fmtPrice,
fmtSigned,
fmtVol,
macd,
partialDayCandle,
rsi,
sessionOHLC,
stochasticKD,
vuManChuSwing,
type Candle,
type CdpLevels,
type SessionMode,
type TickData,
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
}

const DEFAULT_IND: IndicatorSettings = {
  kd: { enabled: true, rsv: 9, kSmooth: 3, dSmooth: 3 },
  macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
  rsi: { enabled: true, period: 14 },
  bollinger: { enabled: true, period: 20, mult: 2 },
  cdp: { enabled: true },
  vmc: { enabled: true, period: 20, mult: 3.5 },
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
    };
  } catch {
    return DEFAULT_IND;
  }
}

const fmt1 = (v: number | null | undefined) => (v == null ? "—" : v.toFixed(1));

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

  const [ind, setInd] = useState<IndicatorSettings>(loadIndicatorSettings);
  const [showParams, setShowParams] = useState(false);
  useEffect(() => {
    try {
      localStorage.setItem(IND_STORAGE_KEY, JSON.stringify(ind));
    } catch {
      // storage unavailable; settings simply won't persist
    }
  }, [ind]);

  // ---- Replay state -------------------------------------------------------
  const [cursor, setCursor] = useState(0); // ticks revealed so far
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(60);
  const cursorRef = useRef(0);
  const speedRef = useRef(60);
  speedRef.current = speed;

  // Anti-lookahead: a freshly loaded day starts at its first tick with
  // nothing of the day revealed, and replay auto-starts; the user can drag
  // the progress slider to the end for the completed day at any time.
  useEffect(() => {
    if (ticks) {
      cursorRef.current = 0;
      setCursor(0);
      setPlaying(true);
    }
  }, [ticks]);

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
      formingLast: cursor > 0 && cursor < ticks.count,
    };
  }, [ticks, summary, candles, tf, mode, prevTicks, ind, days, selectedIdx, cursor]);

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
    return opts.sort((a, b) => a.date.localeCompare(b.date));
  }, [days, missing]);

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
            onChange={(e) => {
              setSelectedDate(e.target.value);
              setPlaying(false);
            }}
          >
            {dayOptions.map((o) => (
              <option key={o.date} value={o.date} disabled={o.disabled}>
                {o.label}
              </option>
            ))}
          </select>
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
            ] as { key: keyof IndicatorSettings; label: string }[]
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
          <span className="w-full">參數修改即時重算，設定會保存在此裝置。CDP 無參數（由前一交易日高／低／收計算）。</span>
        </div>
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
      {(ind.kd.enabled || ind.macd.enabled || ind.rsi.enabled || ind.bollinger.enabled || ind.cdp.enabled || ind.vmc.enabled) && hoverCandle && (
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
        </div>
      )}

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
          />
        )}
      </div>

      {/* Replay transport */}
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

      {/* Recent trades + data notes */}
      <div className="mt-3 grid gap-3 pb-6 lg:grid-cols-[1fr_380px]">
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

        <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3 text-sm leading-relaxed text-[var(--dim)]" aria-label="資料說明">
          <h2 className="text-sm font-semibold text-[var(--text)]">資料說明</h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5">
            <li>來源：{dataset.data.source}（期交所每日 TICK 檔案 Daily_YYYY_MM_DD.zip），範圍 2026-11-12 ~ 2026-12-11，共 {days.length} 個交易日、{(dataset.data.totalTicks ?? 0).toLocaleString("en-US")} 筆 TX 近月 tick。</li>
            <li>近月判定：每日取商品代號 TX、到期月份不含「/」的單月合約（排除價差組合），以當日成交量最大者為近月；2026-11-19 起由 202611 換月為 202612。</li>
            <li>成交量：原始檔案成交數量為買賣合計（B+S），圖中量為除以 2 後的口數。</li>
            <li>交易日定義：前一曆日 15:00 夜盤開盤 → 當日 05:00 收盤；08:45 ~ 13:45 為日盤。05:00 與 13:45 的收盤 tick 併入該盤最後一根分鐘 K。</li>
            <li>60K 依盤別對齊：夜盤 15:00、16:00、…、04:00；日盤 08:45、09:45、10:45、11:45、12:45。1K／5K 依時鐘對齊（夜盤自 15:00、日盤自 08:45 起算）。</li>
            <li>技術指標（KD／MACD／RSI／布林／CDP／VuManChu）以目前時間刻度與盤別的 K 棒計算，只使用回放游標以前的資料（含前一交易日 K 棒暖機），不偷看未來；形成中 K 棒的指標值隨 tick 即時變動，VuManChu 未收 K 的 Buy／Sell 標籤以空心半透明表示未確認。</li>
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
  );
}
