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

// ---------------------------------------------------------------------------
// Order flow — TICK RULE ESTIMATES ONLY. The source ticks carry trade time,
// price and volume only: no bid/ask quotes and no order book, so the true
// aggressor side is unknowable. The classic tick rule estimates it: an
// uptick (price above the previous tick) counts as buyer-initiated, a
// downtick as seller-initiated, a zero tick keeps the previous direction,
// and the day's first tick is neutral (volume split evenly). Every UI
// surface built on these numbers must label them as estimates.
// ---------------------------------------------------------------------------

export interface TickSides {
  buy: Float64Array; // estimated buyer-initiated contracts per tick
  sell: Float64Array; // estimated seller-initiated contracts per tick
  dir: Int8Array; // 1 buy, -1 sell, 0 neutral (only before any directional tick)
}

/** Tick-rule side classification for a whole day, computed once per day. */
export function tickRuleSides(ticks: TickData): TickSides {
  const buy = new Float64Array(ticks.count);
  const sell = new Float64Array(ticks.count);
  const dir = new Int8Array(ticks.count);
  let d = 0;
  for (let i = 0; i < ticks.count; i++) {
    const price = ticks.price[i] ?? 0;
    if (i > 0) {
      const prev = ticks.price[i - 1] ?? price;
      if (price > prev) d = 1;
      else if (price < prev) d = -1;
    }
    dir[i] = d;
    const v = ticks.vol[i] ?? 0;
    if (d > 0) buy[i] = v;
    else if (d < 0) sell[i] = v;
    else {
      buy[i] = v / 2;
      sell[i] = v / 2;
    }
  }
  return { buy, sell, dir };
}

/**
 * Incremental per-candle order-flow accumulator. `buy`/`sell` stay aligned
 * with aggregateIntraday(ticks, upto, tf, mode) for the same arguments, so
 * replay advances tick by tick without rescanning the day; asking for a
 * smaller `upto` than already reached restarts the accumulation.
 */
export interface OrderFlowState {
  upto: number;
  buy: number[];
  sell: number[];
  curBucket: number;
}

export function newOrderFlowState(): OrderFlowState {
  return { upto: 0, buy: [], sell: [], curBucket: NaN };
}

export function advanceOrderFlow(
  state: OrderFlowState,
  ticks: TickData,
  sides: TickSides,
  upto: number,
  tf: Timeframe,
  mode: SessionMode,
): void {
  const n = Math.min(upto, ticks.count);
  if (n < state.upto) {
    state.upto = 0;
    state.buy = [];
    state.sell = [];
    state.curBucket = NaN;
  }
  for (let i = state.upto; i < n; i++) {
    const s = ticks.sec[i] ?? 0;
    if (mode === "day" && s < DAY_START) continue;
    const bucket = tf === "D" ? 0 : bucketStart(s, tf);
    if (bucket !== state.curBucket) {
      state.curBucket = bucket;
      state.buy.push(0);
      state.sell.push(0);
    }
    const last = state.buy.length - 1;
    if (last < 0) continue;
    state.buy[last] = (state.buy[last] ?? 0) + (sides.buy[i] ?? 0);
    state.sell[last] = (state.sell[last] ?? 0) + (sides.sell[i] ?? 0);
  }
  state.upto = n;
}

// ---------------------------------------------------------------------------
// ATR (Wilder smoothing). Used by the SMC toolkit below: FVG minimum size
// can be expressed as an ATR multiple, and Order Block displacement is
// measured against ATR.
// ---------------------------------------------------------------------------

/** Wilder ATR; entries before the seed window are null. */
export function atrSeries(candles: Candle[], period: number): (number | null)[] {
  const n = candles.length;
  const out: (number | null)[] = new Array(n).fill(null);
  if (period <= 0 || n === 0) return out;
  const tr = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    if (!c) continue;
    if (i === 0) {
      tr[i] = c.high - c.low;
    } else {
      const prevClose = candles[i - 1]?.close ?? c.close;
      tr[i] = Math.max(
        c.high - c.low,
        Math.abs(c.high - prevClose),
        Math.abs(c.low - prevClose),
      );
    }
  }
  if (n < period) return out;
  let atr = 0;
  for (let i = 0; i < period; i++) atr += tr[i] ?? 0;
  atr /= period;
  out[period - 1] = atr;
  for (let i = period; i < n; i++) {
    atr = (atr * (period - 1) + (tr[i] ?? 0)) / period;
    out[i] = atr;
  }
  return out;
}

// ---------------------------------------------------------------------------
// SMC zones (FVG + Order Block), aligned with the TradingView
// "FVG + Order Block Toolkit [ForexCracked]":
//  - Zones extend right until mitigated or older than Max zone age.
//  - Mitigation mode "touch": trading into the zone is a partial fill and
//    crossing the far edge (wick) fills it (the original FVG behaviour).
//  - Mitigation mode "close" (Toolkit): only a CLOSE crossing the far edge
//    mitigates the zone; a close entering the zone is the touch marker.
// Detection runs only over revealed candles, so nothing can look ahead.
// ---------------------------------------------------------------------------

export type MitigationMode = "touch" | "close";

export interface ZoneMitigation {
  touchIdx: number | null;
  filledIdx: number | null; // mitigation candle (mode-dependent)
  expiredIdx: number | null; // removed by Max zone age before mitigation
}

function zoneMitigation(
  candles: Candle[],
  fromIdx: number,
  dir: "bull" | "bear",
  top: number,
  bottom: number,
  mode: MitigationMode,
  maxAge: number,
): ZoneMitigation {
  const n = candles.length;
  let touchIdx: number | null = null;
  let filledIdx: number | null = null;
  for (let j = fromIdx + 1; j < n; j++) {
    const c = candles[j];
    if (!c) continue;
    if (mode === "close") {
      if (dir === "bull") {
        if (c.close <= bottom) {
          filledIdx = j;
          if (touchIdx == null) touchIdx = j;
          break;
        }
        if (c.close <= top && touchIdx == null) touchIdx = j;
      } else {
        if (c.close >= top) {
          filledIdx = j;
          if (touchIdx == null) touchIdx = j;
          break;
        }
        if (c.close >= bottom && touchIdx == null) touchIdx = j;
      }
    } else {
      if (dir === "bull") {
        if (c.low <= bottom) {
          filledIdx = j;
          if (touchIdx == null) touchIdx = j;
          break;
        }
        if (c.low <= top && touchIdx == null) touchIdx = j;
      } else {
        if (c.high >= top) {
          filledIdx = j;
          if (touchIdx == null) touchIdx = j;
          break;
        }
        if (c.high >= bottom && touchIdx == null) touchIdx = j;
      }
    }
  }
  let expiredIdx: number | null = null;
  if (maxAge > 0) {
    const expiry = fromIdx + maxAge;
    if (expiry < n && (filledIdx == null || filledIdx > expiry)) {
      expiredIdx = expiry;
      filledIdx = null;
      if (touchIdx != null && touchIdx > expiry) touchIdx = null;
    }
  }
  return { touchIdx, filledIdx, expiredIdx };
}

// ---------------------------------------------------------------------------
// Fair Value Gaps (FVG): a three-candle imbalance. Bullish: candle 3's low
// is above candle 1's high, leaving the untraded zone [c1.high, c3.low].
// Bearish: candle 3's high is below candle 1's low, zone [c3.high, c1.low].
// Minimum size is either a fixed point count or an ATR multiple (ATR read
// at the third candle).
// ---------------------------------------------------------------------------

export interface FvgZone {
  dir: "bull" | "bear";
  top: number;
  bottom: number;
  size: number; // gap size in points
  startIdx: number; // middle (displacement) candle index in the input array
  formedIdx: number; // third candle index — the gap exists from here on
  touchIdx: number | null; // first later candle trading into the zone
  filledIdx: number | null; // mitigation candle (null while still active)
  expiredIdx: number | null; // removed by Max zone age
}

export interface FvgOptions {
  minGapPoints: number;
  /** When set (with `atr`), the minimum gap is this × ATR at formation. */
  minGapAtrMult: number | null;
  atr: (number | null)[] | null;
  mitigation: MitigationMode;
  maxAge: number; // candles; 0 = unlimited
}

export function detectFvg(candles: Candle[], opts: FvgOptions): FvgZone[] {
  const zones: FvgZone[] = [];
  const n = candles.length;
  for (let i = 2; i < n; i++) {
    const c1 = candles[i - 2];
    const c3 = candles[i];
    if (!c1 || !c3) continue;
    let dir: "bull" | "bear" | null = null;
    let top = 0;
    let bottom = 0;
    if (c3.low > c1.high) {
      dir = "bull";
      bottom = c1.high;
      top = c3.low;
    } else if (c3.high < c1.low) {
      dir = "bear";
      top = c1.low;
      bottom = c3.high;
    }
    if (!dir) continue;
    const size = top - bottom;
    let minRequired = opts.minGapPoints;
    if (opts.minGapAtrMult != null) {
      const a = opts.atr?.[i];
      if (a == null) continue;
      minRequired = opts.minGapAtrMult * a;
    }
    if (size < minRequired) continue;
    const m = zoneMitigation(candles, i, dir, top, bottom, opts.mitigation, opts.maxAge);
    zones.push({
      dir, top, bottom, size,
      startIdx: i - 1, formedIdx: i,
      touchIdx: m.touchIdx, filledIdx: m.filledIdx, expiredIdx: m.expiredIdx,
    });
  }
  return zones;
}

// ---------------------------------------------------------------------------
// Order Blocks (displacement type, ForexCracked Toolkit): when a candle's
// body |close − open| exceeds displacement × ATR, the LAST opposite candle
// within `lookback` candles before it becomes the block — a bullish
// displacement looks for the last down candle, a bearish one for the last
// up candle — and that candle's high/low is the zone. One block per
// (direction, origin candle): repeated displacements re-using the same
// origin candle do not stack duplicates.
// ---------------------------------------------------------------------------

export interface ObZone {
  dir: "bull" | "bear";
  top: number;
  bottom: number;
  startIdx: number; // the origin (opposite) candle — the zone starts here
  formedIdx: number; // the displacement candle — the block exists from here
  body: number; // displacement candle body, points
  touchIdx: number | null;
  filledIdx: number | null;
  expiredIdx: number | null;
}

export interface ObOptions {
  atr: (number | null)[];
  dispMult: number;
  lookback: number;
  mitigation: MitigationMode;
  maxAge: number; // candles; 0 = unlimited
}

export function detectOrderBlocks(candles: Candle[], opts: ObOptions): ObZone[] {
  const zones: ObZone[] = [];
  const seen = new Set<string>();
  const n = candles.length;
  for (let i = 0; i < n; i++) {
    const c = candles[i];
    const a = opts.atr[i];
    if (!c || a == null || a <= 0) continue;
    const body = Math.abs(c.close - c.open);
    if (body <= opts.dispMult * a) continue;
    if (c.close === c.open) continue;
    const dir: "bull" | "bear" = c.close > c.open ? "bull" : "bear";
    let origin = -1;
    const from = Math.max(0, i - opts.lookback);
    for (let j = i - 1; j >= from; j--) {
      const o = candles[j];
      if (!o) continue;
      const opposite = dir === "bull" ? o.close < o.open : o.close > o.open;
      if (opposite) {
        origin = j;
        break;
      }
    }
    if (origin < 0) continue;
    const key = `${dir}|${origin}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const o = candles[origin];
    if (!o) continue;
    const top = o.high;
    const bottom = o.low;
    const m = zoneMitigation(candles, i, dir, top, bottom, opts.mitigation, opts.maxAge);
    zones.push({
      dir, top, bottom,
      startIdx: origin, formedIdx: i, body,
      touchIdx: m.touchIdx, filledIdx: m.filledIdx, expiredIdx: m.expiredIdx,
    });
  }
  return zones;
}

// ---------------------------------------------------------------------------
// Footprint: per-price-level estimated buy/sell distribution for one candle,
// grouped into `step`-point price buckets (bucket label = its lower edge).
// ---------------------------------------------------------------------------

export interface FootprintLevel {
  price: number; // bucket lower edge
  buy: number;
  sell: number;
  total: number;
}

export interface FootprintResult {
  levels: FootprintLevel[]; // sorted by price, descending
  poc: number; // bucket with the largest total volume
  totalVol: number;
  buy: number;
  sell: number;
  delta: number;
}

export function buildFootprint(
  ticks: TickData,
  sides: TickSides,
  fromTick: number,
  toTick: number,
  step: number,
): FootprintResult | null {
  if (fromTick < 0 || toTick < fromTick || fromTick >= ticks.count) return null;
  const end = Math.min(toTick, ticks.count - 1);
  const map = new Map<number, { buy: number; sell: number }>();
  let buy = 0;
  let sell = 0;
  for (let i = fromTick; i <= end; i++) {
    const price = ticks.price[i] ?? 0;
    const g = Math.floor(price / Math.max(1, step)) * Math.max(1, step);
    let lv = map.get(g);
    if (!lv) {
      lv = { buy: 0, sell: 0 };
      map.set(g, lv);
    }
    const b = sides.buy[i] ?? 0;
    const s = sides.sell[i] ?? 0;
    lv.buy += b;
    lv.sell += s;
    buy += b;
    sell += s;
  }
  if (map.size === 0) return null;
  const levels: FootprintLevel[] = [...map.entries()]
    .map(([price, v]) => ({ price, buy: v.buy, sell: v.sell, total: v.buy + v.sell }))
    .sort((a, b) => b.price - a.price);
  let poc = levels[0]?.price ?? 0;
  let maxTotal = -1;
  for (const l of levels) {
    if (l.total > maxTotal) {
      maxTotal = l.total;
      poc = l.price;
    }
  }
  return { levels, poc, totalVol: buy + sell, buy, sell, delta: buy - sell };
}

// ---------------------------------------------------------------------------
// Trade-journal time mapping. Journal timestamps are ISO 8601 strings whose
// wall clock is Asia/Taipei (the form and the quick-record buttons always
// write +08:00). A wall-clock time maps to a trading day + sec offset (sec
// counts from the previous calendar day's 15:00, the tick time base):
//   wall >= 15:00  -> trading day = next calendar date (night-session open)
//   wall <  15:00  -> trading day = same calendar date (after-midnight night
//                     session and the day session both belong to it)
// Arithmetic treats the wall clock as UTC so no timezone database is needed
// and the two functions round-trip exactly.
// ---------------------------------------------------------------------------

export function isoToTradingPos(iso: string): { date: string; sec: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const hh = Number(m[4]);
  const mm = Number(m[5]);
  const ss = Number(m[6] ?? 0);
  if (hh >= 15) {
    const next = new Date(Date.UTC(y, mo - 1, d) + 86_400_000);
    return { date: next.toISOString().slice(0, 10), sec: (hh - 15) * 3600 + mm * 60 + ss };
  }
  return { date: `${m[1]}-${m[2]}-${m[3]}`, sec: (hh + 9) * 3600 + mm * 60 + ss };
}

/** Inverse of isoToTradingPos: trading day + sec offset -> ISO (+08:00). */
export function tradingSecToIso(date: string, sec: number): string {
  const [y = 1970, mo = 1, d = 1] = date.split("-").map(Number);
  const base = Date.UTC(y, mo - 1, d) - 86_400_000 + 15 * 3600_000 + sec * 1000;
  const t = new Date(base);
  const p = (n: number) => String(n).padStart(2, "0");
  return (
    `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())}` +
    `T${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}+08:00`
  );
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
