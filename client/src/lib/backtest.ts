// Swing-signal tick backtest engine.
//
// Strategy: VuManChu Swing (DonovanWall Range Filter) Buy/Sell signals from
// the SAME implementation the chart draws (vuManChuSwing in market.ts),
// computed over a CONTINUOUS candle series spanning every selected trading
// day (night session flows into the day session, days flow into each other),
// so signals near a day boundary use the previous day's candles as history.
//
// Execution is tick-level and look-ahead-free:
//  - A signal is confirmed only at its candle's CLOSE. The fill is the FIRST
//    TICK of the NEXT candle, adjusted by slippage in the adverse direction
//    (long entry / short exit pay up, short entry / long exit receive less).
//  - Always-in-market on signals: an opposite signal closes the open trade
//    and opens the reverse trade at the SAME fill price (the exit's adverse
//    slippage and the new entry's adverse slippage land on the same side).
//  - Stop-loss / take-profit are checked tick by tick while a position is
//    open; the fill is the triggering tick's price ± adverse slippage.
//  - Optional end-of-day flattening closes any open position at the day's
//    LAST tick (no slippage), so nothing is carried overnight.
//  - Warm-up: signals before index period*2 are ignored (the range filter
//    has not stabilised yet).
//  - A position still open when the data runs out is closed at the final
//    tick of the range ("回測結束平倉") so every recorded trade is complete.

import {
  aggregateIntraday,
  partialDayCandle,
  tradingSecToIso,
  vuManChuSwing,
  type Candle,
  type SessionMode,
  type TickData,
  type Timeframe,
} from "./market";

export interface BacktestDayInput {
  date: string;
  contract: string;
  ticks: TickData;
}

export interface BacktestParams {
  tf: Timeframe;
  mode: SessionMode;
  period: number;
  multiplier: number;
  qty: number;
  slippage: number; // points, always adverse
  pointValue: number; // TWD per point (TX: 200)
  feePerSide: number; // TWD per contract per side
  taxRate: number; // futures transaction tax rate (0.002% = 0.00002)
  eodClose: boolean;
  stopLoss: number; // points; 0 = disabled
  takeProfit: number; // points; 0 = disabled
}

export type ExitReason =
  | "反向訊號"
  | "停損"
  | "停利"
  | "每日收盤平倉"
  | "回測結束平倉";

export interface BacktestTrade {
  contract: string;
  side: "long" | "short";
  qty: number;
  entryTime: string; // ISO 8601 (+08:00)
  entryPrice: number; // fill price, slippage included
  exitTime: string;
  exitPrice: number;
  exitReason: ExitReason;
  note: string;
  holdMinutes: number;
}

export interface BacktestResult {
  trades: BacktestTrade[];
  candleCount: number;
  warmupCandles: number;
  signalCount: number; // post-warm-up signals seen (incl. same-direction, ignored)
  contractChanges: { date: string; from: string; to: string }[];
}

interface SimCandle extends Candle {
  date: string;
  contract: string;
  ticks: TickData;
}

function buildCandles(days: BacktestDayInput[], params: BacktestParams): SimCandle[] {
  const out: SimCandle[] = [];
  for (const day of days) {
    if (params.tf === "D") {
      const c = partialDayCandle(day.ticks, day.ticks.count, 0);
      if (c) out.push({ ...c, date: day.date, contract: day.contract, ticks: day.ticks });
    } else {
      for (const c of aggregateIntraday(day.ticks, day.ticks.count, params.tf, params.mode)) {
        out.push({ ...c, date: day.date, contract: day.contract, ticks: day.ticks });
      }
    }
  }
  return out;
}

interface Position {
  side: "long" | "short";
  entryPrice: number;
  entryTime: string;
  contract: string;
  entryCandle: number; // index into the sim candle array
  entryTick: number; // tick index within the entry candle's day
  signalLabel: string; // e.g. "Buy 訊號（5K 12/11 09:30 收K）"
}

export function runBacktest(days: BacktestDayInput[], params: BacktestParams): BacktestResult {
  const candles = buildCandles(days, params);
  const contractChanges: { date: string; from: string; to: string }[] = [];
  for (let i = 1; i < days.length; i++) {
    const prev = days[i - 1];
    const cur = days[i];
    if (prev && cur && prev.contract !== cur.contract) {
      contractChanges.push({ date: cur.date, from: prev.contract, to: cur.contract });
    }
  }
  const warmup = params.period * 2;
  if (candles.length === 0) {
    return { trades: [], candleCount: 0, warmupCandles: warmup, signalCount: 0, contractChanges };
  }

  const vmc = vuManChuSwing(candles, params.period, params.multiplier);
  const slip = params.slippage;
  const trades: BacktestTrade[] = [];
  let pos: Position | null = null;
  let pending: { dir: "buy" | "sell"; label: string } | null = null;
  let signalCount = 0;

  const closePos = (exitPrice: number, exitTime: string, reason: ExitReason) => {
    if (!pos) return;
    const holdMinutes =
      Math.round(((Date.parse(exitTime) - Date.parse(pos.entryTime)) / 60000) * 10) / 10;
    trades.push({
      contract: pos.contract,
      side: pos.side,
      qty: params.qty,
      entryTime: pos.entryTime,
      entryPrice: pos.entryPrice,
      exitTime,
      exitPrice,
      exitReason: reason,
      note: `Swing ${pos.signalLabel} 進場；出場：${reason}`,
      holdMinutes,
    });
    pos = null;
  };

  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    if (!c || c.firstTick < 0) continue;
    const t = c.ticks;

    // 1) Execute a pending signal at this candle's FIRST tick.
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

    // 2) Tick-by-tick stop-loss / take-profit while a position is open.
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

    // 3) End-of-day flattening at the day's last tick.
    const next = candles[i + 1];
    const isLastOfDay = !next || next.date !== c.date;
    if (params.eodClose && pos && isLastOfDay) {
      const li = t.count - 1;
      closePos(t.price[li] ?? 0, tradingSecToIso(c.date, t.sec[li] ?? 0), "每日收盤平倉");
    }

    // 4) Signal confirmed at this candle's close -> pending for next candle.
    if (i >= warmup) {
      const sig = vmc.signals[i];
      if (sig) {
        signalCount++;
        const label = `${sig === "buy" ? "Buy" : "Sell"} 訊號（${params.tf === "D" ? c.date : `${c.date} K棒#${i}`}）`;
        if (!pos) pending = { dir: sig, label };
        else if (pos.side === "long" && sig === "sell") pending = { dir: sig, label };
        else if (pos.side === "short" && sig === "buy") pending = { dir: sig, label };
        else pending = null; // same direction as the open position: nothing to do
      }
    }
  }

  // 5) Data exhausted with a position open: flatten at the final tick.
  if (pos) {
    const last = candles[candles.length - 1];
    if (last) {
      const t = last.ticks;
      const li = t.count - 1;
      closePos(t.price[li] ?? 0, tradingSecToIso(last.date, t.sec[li] ?? 0), "回測結束平倉");
    }
  }

  return { trades, candleCount: candles.length, warmupCandles: warmup, signalCount, contractChanges };
}

/** PnL for one backtest trade — MUST mirror computeTradePnl in server actions. */
export function backtestTradePnl(
  t: BacktestTrade,
  params: Pick<BacktestParams, "pointValue" | "feePerSide" | "taxRate">,
): { grossPoints: number; grossTwd: number; feesTwd: number; taxTwd: number; netTwd: number } {
  const dirSign = t.side === "long" ? 1 : -1;
  const grossPoints = dirSign * (t.exitPrice - t.entryPrice) * t.qty;
  const grossTwd = grossPoints * params.pointValue;
  const feesTwd = params.feePerSide * t.qty * 2;
  const taxTwd = (t.entryPrice + t.exitPrice) * params.pointValue * t.qty * params.taxRate;
  const round2 = (v: number) => Math.round(v * 100) / 100;
  return {
    grossPoints,
    grossTwd: round2(grossTwd),
    feesTwd: round2(feesTwd),
    taxTwd: round2(taxTwd),
    netTwd: round2(grossTwd - feesTwd - taxTwd),
  };
}
