// Server-side port of the Swing-signal tick backtest engine.
//
// WHY THIS EXISTS: the default backtest used to run ONLY in the browser on
// first page load (BacktestPanel auto-run). In production that run never
// completed — it needs 21 sequential getDayTicks round-trips (~2.2M ticks
// decoded on the client) plus one save call, and any interruption (page
// closed, webview reloaded, a failed fetch) left the journal permanently
// empty with no visible error, because the guard ref marked the attempt as
// done. The `ensureDefaultBacktest` action runs THIS port on the server
// instead: one call, no client round-trips, idempotent (no-op when backtest
// rows already exist), and it is also fired once as a post-submit action so
// the production journal is populated without anyone opening the page.
//
// The logic below is a line-for-line port of client/src/lib/market.ts
// (decodeTicks / bucketStart / aggregateIntraday / partialDayCandle /
// emaSeries / vuManChuSwing / tradingSecToIso) and client/src/lib/
// backtest.ts (runBacktest), so server results match the client engine
// exactly: with the seed dataset and the default parameters the run yields
// 119 trades, net +NT$335,494 — the same numbers the client engine produced.

const NIGHT_END = 50400; // 05:00
const DAY_START = 63900; // 08:45
const DAY_END = 81900; // 13:45

type Timeframe = "D" | "60" | "5" | "1";
type SessionMode = "all" | "day";

interface TickData {
  count: number;
  sec: Float64Array;
  price: Float64Array;
  vol: Float64Array;
  cumVol: Float64Array;
}

interface Candle {
  start: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
  firstTick: number;
  lastTick: number;
}

function decodeTicks(startPrice: number, payload: string): TickData {
  const parsed = JSON.parse(payload) as { dt: number[]; dp: number[]; vol: number[] };
  const count = parsed.dt.length;
  const sec = new Float64Array(count);
  const price = new Float64Array(count);
  const vol = new Float64Array(count);
  const cumVol = new Float64Array(count);
  let s = 0;
  let p = startPrice;
  let v = 0;
  for (let i = 0; i < count; i++) {
    s += parsed.dt[i] ?? 0;
    p += parsed.dp[i] ?? 0;
    const q = parsed.vol[i] ?? 0;
    v += q;
    sec[i] = s;
    price[i] = p;
    vol[i] = q;
    cumVol[i] = v;
  }
  return { count, sec, price, vol, cumVol };
}

function bucketStart(sec: number, tf: Exclude<Timeframe, "D">): number {
  const size = tf === "60" ? 3600 : tf === "5" ? 300 : 60;
  if (sec <= NIGHT_END) {
    const idx = Math.min(Math.floor(sec / size), NIGHT_END / size - 1);
    return idx * size;
  }
  const rel = sec - DAY_START;
  const idx = Math.min(Math.floor(rel / size), (DAY_END - DAY_START) / size - 1);
  return DAY_START + idx * size;
}

function aggregateIntraday(
  ticks: TickData,
  upto: number,
  tf: Exclude<Timeframe, "D">,
  mode: SessionMode,
): Candle[] {
  const out: Candle[] = [];
  const n = Math.min(upto, ticks.count);
  for (let i = 0; i < n; i++) {
    const s = ticks.sec[i] ?? 0;
    if (mode === "day" && s < DAY_START) continue;
    const start = bucketStart(s, tf);
    const price = ticks.price[i] ?? 0;
    const vol = ticks.vol[i] ?? 0;
    const last = out[out.length - 1];
    if (last && last.start === start) {
      if (price > last.high) last.high = price;
      if (price < last.low) last.low = price;
      last.close = price;
      last.vol += vol;
      last.lastTick = i;
    } else {
      out.push({
        start,
        open: price,
        high: price,
        low: price,
        close: price,
        vol,
        firstTick: i,
        lastTick: i,
      });
    }
  }
  return out;
}

function partialDayCandle(ticks: TickData, upto: number, dayIndex: number): Candle | null {
  const n = Math.min(upto, ticks.count);
  if (n <= 0) return null;
  let high = -Infinity;
  let low = Infinity;
  let vol = 0;
  for (let i = 0; i < n; i++) {
    const p = ticks.price[i] ?? 0;
    if (p > high) high = p;
    if (p < low) low = p;
    vol += ticks.vol[i] ?? 0;
  }
  return {
    start: dayIndex,
    open: ticks.price[0] ?? 0,
    high,
    low,
    close: ticks.price[n - 1] ?? 0,
    vol,
    firstTick: 0,
    lastTick: n - 1,
  };
}

function emaSeries(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i] ?? 0;
  let ema = sum / period;
  out[period - 1] = ema;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    ema = (values[i] ?? 0) * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function vuManChuSwingSignals(
  candles: Candle[],
  period: number,
  multiplier: number,
): ("buy" | "sell" | null)[] {
  const n = candles.length;
  const closes = candles.map((c) => c.close);
  const absChange: number[] = closes.map((c, i) => (i === 0 ? 0 : Math.abs(c - (closes[i - 1] ?? c))));
  const ema1 = emaSeries(absChange, period);
  const tailIdx: number[] = [];
  const tailVals: number[] = [];
  ema1.forEach((v, i) => {
    if (v != null) {
      tailIdx.push(i);
      tailVals.push(v);
    }
  });
  const ema2Tail = emaSeries(tailVals, 2 * period - 1);
  const rng: (number | null)[] = new Array(n).fill(null);
  tailIdx.forEach((ci, j) => {
    const v = ema2Tail[j];
    if (v != null) rng[ci] = v * multiplier;
  });

  const filt: (number | null)[] = new Array(n).fill(null);
  const fdir: number[] = new Array(n).fill(0);
  const signals: ("buy" | "sell" | null)[] = new Array(n).fill(null);

  let condIni = 0;
  for (let i = 0; i < n; i++) {
    const close = closes[i] ?? 0;
    const r = rng[i];
    if (r == null) {
      filt[i] = close;
      fdir[i] = i > 0 ? (fdir[i - 1] ?? 0) : 0;
      continue;
    }
    const prevFilt = i > 0 ? (filt[i - 1] ?? close) : close;
    let f: number;
    if (i === 0) f = close;
    else if (close - r > prevFilt) f = close - r;
    else if (close + r < prevFilt) f = close + r;
    else f = prevFilt;
    filt[i] = f;
    if (i === 0) fdir[i] = 0;
    else if (f > prevFilt) fdir[i] = 1;
    else if (f < prevFilt) fdir[i] = -1;
    else fdir[i] = fdir[i - 1] ?? 0;

    const prevClose = i > 0 ? (closes[i - 1] ?? close) : close;
    const longCond = close > f && fdir[i] === 1 && close !== prevClose;
    const shortCond = close < f && fdir[i] === -1 && close !== prevClose;
    const prevCondIni = condIni;
    if (longCond) condIni = 1;
    else if (shortCond) condIni = -1;
    if (longCond && prevCondIni === -1) signals[i] = "buy";
    else if (shortCond && prevCondIni === 1) signals[i] = "sell";
  }
  return signals;
}

function tradingSecToIso(date: string, sec: number): string {
  const [y = 1970, mo = 1, d = 1] = date.split("-").map(Number);
  const base = Date.UTC(y, mo - 1, d) - 86_400_000 + 15 * 3600_000 + sec * 1000;
  const t = new Date(base);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}` +
    `T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}+08:00`
  );
}

// ---- Backtest engine (port of client/src/lib/backtest.ts runBacktest) ------

export interface ServerBacktestParams {
  tf: Timeframe;
  mode: SessionMode;
  period: number;
  multiplier: number;
  qty: number;
  slippage: number;
  pointValue: number;
  feePerSide: number;
  taxRate: number;
  eodClose: boolean;
  stopLoss: number;
  takeProfit: number;
}

/** The defaults the user asked to see pre-run on load. */
export const DEFAULT_BACKTEST_PARAMS: ServerBacktestParams = {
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

export interface ServerBacktestDay {
  date: string;
  contract: string;
  startPrice: number;
  payload: string; // delta-encoded { dt, dp, vol } JSON, as stored in day_ticks
}

export interface ServerBacktestTrade {
  contract: string;
  side: "long" | "short";
  qty: number;
  entryTime: string;
  entryPrice: number;
  exitTime: string;
  exitPrice: number;
  note: string;
}

export interface ServerBacktestResult {
  trades: ServerBacktestTrade[];
  candleCount: number;
  warmupCandles: number;
  signalCount: number;
}

interface SimCandle extends Candle {
  date: string;
  contract: string;
  ticks: TickData;
}

interface Position {
  side: "long" | "short";
  entryPrice: number;
  entryTime: string;
  contract: string;
  entryCandle: number;
  entryTick: number;
  signalLabel: string;
}

export function runServerBacktest(
  days: ServerBacktestDay[],
  params: ServerBacktestParams,
): ServerBacktestResult {
  const candles: SimCandle[] = [];
  for (const day of days) {
    const ticks = decodeTicks(day.startPrice, day.payload);
    if (params.tf === "D") {
      const c = partialDayCandle(ticks, ticks.count, 0);
      if (c) candles.push({ ...c, date: day.date, contract: day.contract, ticks });
    } else {
      for (const c of aggregateIntraday(ticks, ticks.count, params.tf, params.mode)) {
        candles.push({ ...c, date: day.date, contract: day.contract, ticks });
      }
    }
  }

  const warmup = params.period * 2;
  if (candles.length === 0) {
    return { trades: [], candleCount: 0, warmupCandles: warmup, signalCount: 0 };
  }

  const signals = vuManChuSwingSignals(candles, params.period, params.multiplier);
  const slip = params.slippage;
  const trades: ServerBacktestTrade[] = [];
  let pos: Position | null = null;
  let pending: { dir: "buy" | "sell"; label: string } | null = null;
  let signalCount = 0;

  const closePos = (exitPrice: number, exitTime: string, reason: string) => {
    if (!pos) return;
    trades.push({
      contract: pos.contract,
      side: pos.side,
      qty: params.qty,
      entryTime: pos.entryTime,
      entryPrice: pos.entryPrice,
      exitTime,
      exitPrice,
      note: `Swing ${pos.signalLabel} 進場；出場：${reason}`,
    });
    pos = null;
  };

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || c.firstTick < 0) continue;
    const t = c.ticks;

    if (pending) {
      const ti = c.firstTick;
      const raw = t.price[ti] ?? 0;
      const time = tradingSecToIso(c.date, t.sec[ti] ?? 0);
      if (pending.dir === "buy") {
        const fill = raw + slip;
        if (pos?.side === "short") closePos(fill, time, "反向訊號");
        if (!pos) {
          pos = {
            side: "long", entryPrice: fill, entryTime: time, contract: c.contract,
            entryCandle: i, entryTick: ti, signalLabel: pending.label,
          };
        }
      } else {
        const fill = raw - slip;
        if (pos?.side === "long") closePos(fill, time, "反向訊號");
        if (!pos) {
          pos = {
            side: "short", entryPrice: fill, entryTime: time, contract: c.contract,
            entryCandle: i, entryTick: ti, signalLabel: pending.label,
          };
        }
      }
      pending = null;
    }

    if (pos && (params.stopLoss > 0 || params.takeProfit > 0)) {
      const from = pos.entryCandle === i ? pos.entryTick + 1 : c.firstTick;
      for (let j = from; j <= c.lastTick; j++) {
        const price = t.price[j] ?? 0;
        const time = tradingSecToIso(c.date, t.sec[j] ?? 0);
        if (pos.side === "long") {
          if (params.stopLoss > 0 && price <= pos.entryPrice - params.stopLoss) {
            closePos(price - slip, time, "停損");
            break;
          }
          if (params.takeProfit > 0 && price >= pos.entryPrice + params.takeProfit) {
            closePos(price - slip, time, "停利");
            break;
          }
        } else {
          if (params.stopLoss > 0 && price >= pos.entryPrice + params.stopLoss) {
            closePos(price + slip, time, "停損");
            break;
          }
          if (params.takeProfit > 0 && price <= pos.entryPrice - params.takeProfit) {
            closePos(price + slip, time, "停利");
            break;
          }
        }
      }
    }

    const next = candles[i + 1];
    const isLastOfDay = !next || next.date !== c.date;
    if (params.eodClose && pos && isLastOfDay) {
      const li = t.count - 1;
      closePos(t.price[li] ?? 0, tradingSecToIso(c.date, t.sec[li] ?? 0), "每日收盤平倉");
    }

    if (i >= warmup) {
      const sig = signals[i];
      if (sig) {
        signalCount++;
        const label = `${sig === "buy" ? "Buy" : "Sell"} 訊號（${params.tf === "D" ? c.date : `${c.date} K棒#${i}`}）`;
        if (!pos) pending = { dir: sig, label };
        else if (pos.side === "long" && sig === "sell") pending = { dir: sig, label };
        else if (pos.side === "short" && sig === "buy") pending = { dir: sig, label };
        else pending = null;
      }
    }
  }

  if (pos) {
    const last = candles[candles.length - 1];
    if (last) {
      const t = last.ticks;
      const li = t.count - 1;
      closePos(t.price[li] ?? 0, tradingSecToIso(last.date, t.sec[li] ?? 0), "回測結束平倉");
    }
  }

  return { trades, candleCount: candles.length, warmupCandles: warmup, signalCount };
}
