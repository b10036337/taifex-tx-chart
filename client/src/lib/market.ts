// Market-data core for the TX near-month terminal: tick decoding, candle
// aggregation per the exchange session rules, and time formatting.
//
// Time base: a tick's `sec` counts seconds from the previous calendar day's
// 15:00. Night session 15:00 -> next-day 05:00 is sec 0..50400; the day
// session 08:45 -> 13:45 is sec 63900..81900.

export const NIGHT_END = 50400; // 05:00
export const DAY_START = 63900; // 08:45
export const DAY_END = 81900; // 13:45

export type Timeframe = "D" | "60" | "5" | "1";
export type SessionMode = "all" | "day";

export interface TickData {
  count: number;
  sec: Float64Array; // seconds from previous day 15:00
  price: Float64Array;
  vol: Float64Array;
  cumVol: Float64Array; // cumulative contracts up to and including each tick
}

export interface Candle {
  start: number; // bucket start, in sec (intraday) or day index (daily)
  open: number;
  high: number;
  low: number;
  close: number;
  vol: number;
  firstTick: number; // index of first tick in this candle, -1 when tick-less
  lastTick: number;
}

/** Decode the server's delta-encoded payload into absolute tick arrays. */
export function decodeTicks(
  startPrice: number,
  payload: string,
): TickData {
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

/** Clock label (HH:MM) for a sec offset: 15:00 + sec, wrapping past midnight. */
export function clockOf(sec: number, withSeconds = false): string {
  const total = (15 * 3600 + sec) % 86400;
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = Math.floor(total % 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return withSeconds ? `${pad(hh)}:${pad(mm)}:${pad(ss)}` : `${pad(hh)}:${pad(mm)}`;
}

/**
 * Bucket start (sec) for an intraday tick.
 * 1K/5K align to the clock within each session (night from 15:00, day from
 * 08:45). 60K aligns per session: night 15:00,16:00,...,04:00; day 08:45,
 * 09:45, 10:45, 11:45, 12:45. The closing ticks at exactly 05:00 / 13:45 are
 * clamped into the final bucket of their session instead of opening a new one.
 */
export function bucketStart(sec: number, tf: Exclude<Timeframe, "D">): number {
  const size = tf === "60" ? 3600 : tf === "5" ? 300 : 60;
  if (sec <= NIGHT_END) {
    const idx = Math.min(Math.floor(sec / size), NIGHT_END / size - 1);
    return idx * size;
  }
  const rel = sec - DAY_START;
  const idx = Math.min(Math.floor(rel / size), (DAY_END - DAY_START) / size - 1);
  return DAY_START + idx * size;
}

/**
 * Aggregate ticks [0, upto) into candles for an intraday timeframe.
 * In "day" session mode, night-session ticks are skipped entirely.
 */
export function aggregateIntraday(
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

/** Partial daily candle for the replay day, from ticks [0, upto); null when empty. */
export function partialDayCandle(
  ticks: TickData,
  upto: number,
  dayIndex: number,
): Candle | null {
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

/** First tick index whose sec is >= target (binary search over sorted sec). */
export function firstIndexAtOrAfter(ticks: TickData, targetSec: number): number {
  let lo = 0;
  let hi = ticks.count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ticks.sec[mid] ?? 0) < targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Number of ticks with sec <= targetSec (binary search). */
export function countUpToSec(ticks: TickData, targetSec: number): number {
  let lo = 0;
  let hi = ticks.count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((ticks.sec[mid] ?? 0) <= targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Moving average of closes; entries before the window are null. */
export function movingAverage(candles: Candle[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(candles.length).fill(null);
  let sum = 0;
  for (let i = 0; i < candles.length; i++) {
    sum += candles[i]?.close ?? 0;
    if (i >= period) sum -= candles[i - period]?.close ?? 0;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Technical indicators. Every function takes only the candles revealed so
// far (replay cursor), so no value can look ahead. Warm-up is the caller's
// job: prepend historical candles, compute, then slice off the prefix.
// ---------------------------------------------------------------------------

/** EMA series seeded with the SMA of the first `period` values. */
export function emaSeries(values: number[], period: number): (number | null)[] {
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

export interface KdResult { k: (number | null)[]; d: (number | null)[]; rsv: (number | null)[] }

/** Stochastic KD, Taiwan convention: K = (1-1/ks)·prevK + RSV/ks, seeded 50. */
export function stochasticKD(
  candles: Candle[],
  rsvPeriod: number,
  kSmooth: number,
  dSmooth: number,
): KdResult {
  const n = candles.length;
  const k: (number | null)[] = new Array(n).fill(null);
  const d: (number | null)[] = new Array(n).fill(null);
  const rsv: (number | null)[] = new Array(n).fill(null);
  let prevK = 50;
  let prevD = 50;
  for (let i = 0; i < n; i++) {
    if (i < rsvPeriod - 1) continue;
    let hi = -Infinity;
    let lo = Infinity;
    for (let j = i - rsvPeriod + 1; j <= i; j++) {
      const c = candles[j];
      if (!c) continue;
      if (c.high > hi) hi = c.high;
      if (c.low < lo) lo = c.low;
    }
    const close = candles[i]?.close ?? 0;
    const r = hi === lo ? 50 : ((close - lo) / (hi - lo)) * 100;
    rsv[i] = r;
    const kv = prevK + (r - prevK) / Math.max(1, kSmooth);
    const dv = prevD + (kv - prevD) / Math.max(1, dSmooth);
    k[i] = kv;
    d[i] = dv;
    prevK = kv;
    prevD = dv;
  }
  return { k, d, rsv };
}

export interface MacdResult {
  dif: (number | null)[];
  signal: (number | null)[];
  hist: (number | null)[];
}

/** MACD: DIF = EMA(fast) − EMA(slow); signal = EMA(signalPeriod) of DIF. */
export function macd(candles: Candle[], fast: number, slow: number, signalPeriod: number): MacdResult {
  const closes = candles.map((c) => c.close);
  const emaFast = emaSeries(closes, fast);
  const emaSlow = emaSeries(closes, slow);
  const n = candles.length;
  const dif: (number | null)[] = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const f = emaFast[i];
    const s = emaSlow[i];
    if (f != null && s != null) dif[i] = f - s;
  }
  const signal: (number | null)[] = new Array(n).fill(null);
  const hist: (number | null)[] = new Array(n).fill(null);
  // EMA over the DIF values that exist, seeded with their SMA.
  const difIdx: number[] = [];
  const difVals: number[] = [];
  dif.forEach((v, i) => {
    if (v != null) {
      difIdx.push(i);
      difVals.push(v);
    }
  });
  const sigEma = emaSeries(difVals, signalPeriod);
  difIdx.forEach((ci, j) => {
    const sv = sigEma[j];
    if (sv != null) {
      signal[ci] = sv;
      const dv = dif[ci];
      if (dv != null) hist[ci] = dv - sv;
    }
  });
  return { dif, signal, hist };
}

/** RSI with Wilder smoothing. */
export function rsi(candles: Candle[], period: number): (number | null)[] {
  const n = candles.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (period <= 0 || n <= period) return out;
  let avgGain = 0;
  let avgLoss = 0;
  for (let i = 1; i <= period; i++) {
    const diff = (candles[i]?.close ?? 0) - (candles[i - 1]?.close ?? 0);
    if (diff > 0) avgGain += diff;
    else avgLoss -= diff;
  }
  avgGain /= period;
  avgLoss /= period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  for (let i = period + 1; i < n; i++) {
    const diff = (candles[i]?.close ?? 0) - (candles[i - 1]?.close ?? 0);
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export interface BollingerResult {
  mid: (number | null)[];
  upper: (number | null)[];
  lower: (number | null)[];
}

/** Bollinger Bands: SMA(period) ± mult × population standard deviation. */
export function bollinger(candles: Candle[], period: number, mult: number): BollingerResult {
  const n = candles.length;
  const mid: (number | null)[] = new Array(n).fill(null);
  const upper: (number | null)[] = new Array(n).fill(null);
  const lower: (number | null)[] = new Array(n).fill(null);
  for (let i = period - 1; i < n; i++) {
    let sum = 0;
    for (let j = i - period + 1; j <= i; j++) sum += candles[j]?.close ?? 0;
    const m = sum / period;
    let sq = 0;
    for (let j = i - period + 1; j <= i; j++) {
      const diff = (candles[j]?.close ?? 0) - m;
      sq += diff * diff;
    }
    const sd = Math.sqrt(sq / period);
    mid[i] = m;
    upper[i] = m + mult * sd;
    lower[i] = m - mult * sd;
  }
  return { mid, upper, lower };
}

export interface CdpLevels { cdp: number; ah: number; nh: number; nl: number; al: number }

/** CDP (逆勢操作系統) five levels from the previous day's H / L / C. */
export function computeCDP(prevHigh: number, prevLow: number, prevClose: number): CdpLevels {
  const cdp = (prevHigh + prevLow + 2 * prevClose) / 4;
  const range = prevHigh - prevLow;
  return {
    cdp,
    ah: cdp + range,
    nh: 2 * cdp - prevLow,
    nl: 2 * cdp - prevHigh,
    al: cdp - range,
  };
}

export interface VmcResult {
  filt: (number | null)[];
  upper: (number | null)[];
  lower: (number | null)[];
  rng: (number | null)[];
  fdir: number[]; // 1 up, -1 down, 0 unknown
  signals: ("buy" | "sell" | null)[];
}

/**
 * VuManChu Swing Free — DonovanWall's Range Filter (old version), MPL
 * open source, as published at
 * https://www.tradingview.com/script/q23anHmP-VuManChu-Swing-Free/
 * rng = EMA(EMA(|close−close[1]|, period), 2·period−1) × multiplier;
 * filt follows price only when it moves a full rng away; Buy/Sell labels
 * strictly alternate via the CondIni state machine.
 */
export function vuManChuSwing(candles: Candle[], period: number, multiplier: number): VmcResult {
  const n = candles.length;
  const closes = candles.map((c) => c.close);
  const absChange: number[] = closes.map((c, i) => (i === 0 ? 0 : Math.abs(c - (closes[i - 1] ?? c))));
  const ema1 = emaSeries(absChange, period);
  // EMA of EMA: run the second EMA over the non-null tail of ema1.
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
  const upper: (number | null)[] = new Array(n).fill(null);
  const lower: (number | null)[] = new Array(n).fill(null);
  const fdir: number[] = new Array(n).fill(0);
  const signals: ("buy" | "sell" | null)[] = new Array(n).fill(null);

  let condIni = 0; // 1 = last condition was long, -1 = short, 0 = none yet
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
    upper[i] = f + r;
    lower[i] = f - r;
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
  return { filt, upper, lower, rng, fdir, signals };
}

/** OHLC of one session slice of a decoded day (for CDP previous-day values). */
export function sessionOHLC(
  ticks: TickData,
  fromSec: number,
  toSec: number,
): { open: number; high: number; low: number; close: number } | null {
  let open: number | null = null;
  let high = -Infinity;
  let low = Infinity;
  let close: number | null = null;
  for (let i = 0; i < ticks.count; i++) {
    const s = ticks.sec[i] ?? 0;
    if (s < fromSec || s > toSec) continue;
    const p = ticks.price[i] ?? 0;
    if (open === null) open = p;
    if (p > high) high = p;
    if (p < low) low = p;
    close = p;
  }
  if (open === null || close === null) return null;
  return { open, high, low, close };
}

export function fmtPrice(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}

export function fmtSigned(n: number): string {
  const r = Math.round(n);
  return (r > 0 ? "+" : "") + r.toLocaleString("en-US");
}

export function fmtVol(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}
