// Canvas candlestick chart: price pane (with Bollinger / CDP / VuManChu
// Range Filter overlays) + volume pane + optional KD / MACD / RSI sub-panes,
// crosshair, MA lines, wheel/pinch zoom, drag pan, session separator,
// live-price line. All drawing is on <canvas>; no per-candle DOM nodes.

import { useEffect, useRef, useState } from "react";
import {
  movingAverage,
  type BollingerResult,
  type Candle,
  type CdpLevels,
  type FvgZone,
  type KdResult,
  type MacdResult,
  type ObZone,
  type VmcResult,
} from "../lib/market";

const UP = "#e8452c";
const DOWN = "#1faa6b";
const GRID = "#1c2431";
const AXIS_TEXT = "#8b98a9";
const AMBER = "#f0b90b";
const MA_COLORS = ["#f0b90b", "#4cc3ff", "#c586ff"];
const CDP_COLORS: Record<keyof CdpLevels, string> = {
  ah: "#e8452c",
  nh: "#ff9f43",
  cdp: "#f0b90b",
  nl: "#2ec4b6",
  al: "#1faa6b",
};
const CDP_KEYS: (keyof CdpLevels)[] = ["ah", "nh", "cdp", "nl", "al"];

export interface MaFlags {
  ma5: boolean;
  ma10: boolean;
  ma20: boolean;
}

export interface FvgBox extends FvgZone {
  /** True while the forming (third) candle has not closed yet. */
  provisional: boolean;
}

export interface ObBox extends ObZone {
  /** True while the displacement candle has not closed yet. */
  provisional: boolean;
}

export type DashboardPos = "tr" | "tl" | "br" | "bl";

export interface DashboardData {
  bullFvg: number;
  bearFvg: number;
  bullOb: number;
  bearOb: number;
  total: number;
  position: DashboardPos;
}

export interface FlowData {
  buy: (number | null)[];
  sell: (number | null)[];
  delta: (number | null)[];
  cvd: (number | null)[];
}

export interface BigOrderMark {
  idx: number; // candle index
  price: number;
  vol: number;
  dir: number; // tick-rule direction: 1 buy, -1 sell, 0 neutral
}

/** One trade-journal round trip mapped onto the visible candles. */
export interface TradeMark {
  entry: { idx: number; price: number; side: "long" | "short" } | null;
  exit: { idx: number; price: number } | null;
  /** Net PnL label drawn by the exit point (or the entry point while open). */
  label: string | null;
  open: boolean;
}

export interface IndicatorData {
  bollinger: BollingerResult | null;
  cdp: (CdpLevels | null)[] | null;
  vmc: VmcResult | null;
  kd: KdResult | null;
  macd: MacdResult | null;
  rsi: (number | null)[] | null;
  fvg: FvgBox[] | null;
  ob: ObBox[] | null;
  dashboard: DashboardData | null;
  flow: FlowData | null;
  bigOrders: BigOrderMark[] | null;
  /** True while the last visible candle is still forming (replay mid-day). */
  formingLast: boolean;
}

interface ChartProps {
  candles: Candle[];
  labels: string[];
  hover: number | null;
  onHover: (index: number | null) => void;
  ma: MaFlags;
  lastPrice: number | null;
  separator: { index: number; leftLabel: string; rightLabel: string } | null;
  initialVisible: number;
  indicators: IndicatorData;
  tradeMarks?: TradeMark[];
}

interface Size {
  w: number;
  h: number;
}

type SubKey = "delta" | "kd" | "macd" | "rsi";

export function Chart({
  candles,
  labels,
  hover,
  onHover,
  ma,
  lastPrice,
  separator,
  initialVisible,
  indicators,
  tradeMarks,
}: ChartProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  const [visibleCount, setVisibleCount] = useState(initialVisible);
  const [dashCollapsed, setDashCollapsed] = useState(false);
  const [startIdx, setStartIdx] = useState(0);
  const [crossY, setCrossY] = useState<number | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{ lastX: number; moved: boolean } | null>(null);
  const pinchRef = useRef<{ dist: number; count: number } | null>(null);
  const pinnedRef = useRef(true);

  const total = candles.length;
  const maxStart = Math.max(0, total - visibleCount);

  const subKeys: SubKey[] = [];
  if (indicators.flow) subKeys.push("delta");
  if (indicators.kd) subKeys.push("kd");
  if (indicators.macd) subKeys.push("macd");
  if (indicators.rsi) subKeys.push("rsi");
  const subCount = subKeys.length;

  // Keep the tail pinned while replay appends candles, unless the user
  // has panned away from the end.
  useEffect(() => {
    if (pinnedRef.current) {
      setStartIdx(Math.max(0, total - visibleCount));
    } else {
      setStartIdx((s) => Math.min(s, Math.max(0, total - visibleCount)));
    }
  }, [total, visibleCount]);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      setSize({ w: el.clientWidth, h: el.clientHeight });
    });
    ro.observe(el);
    setSize({ w: el.clientWidth, h: el.clientHeight });
    return () => ro.disconnect();
  }, []);

  const maSeries = [
    ma.ma5 ? movingAverage(candles, 5) : null,
    ma.ma10 ? movingAverage(candles, 10) : null,
    ma.ma20 ? movingAverage(candles, 20) : null,
  ];

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || size.w === 0 || size.h === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.w * dpr);
    canvas.height = Math.round(size.h * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.w, size.h);

    const axisW = 58;
    const axisH = 22;
    const plotW = size.w - axisW;
    const plotH = size.h - axisH;
    const volH = 46;
    const subH = subCount > 0 ? Math.max(58, Math.floor((plotH * 0.42) / subCount)) : 0;
    const priceH = plotH - volH - subCount * subH - (subCount > 0 ? subCount * 4 : 0) - 4;
    const volTop = priceH + 4;

    ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
    ctx.textBaseline = "middle";

    if (total === 0) {
      ctx.fillStyle = AXIS_TEXT;
      ctx.textAlign = "center";
      ctx.fillText("尚無成交資料 — 按播放開始回放", plotW / 2, plotH / 2);
      return;
    }

    const end = Math.min(total, startIdx + visibleCount);
    let lo = Infinity;
    let hi = -Infinity;
    let maxVol = 0;
    for (let i = startIdx; i < end; i++) {
      const c = candles[i];
      if (!c) continue;
      if (c.low < lo) lo = c.low;
      if (c.high > hi) hi = c.high;
      if (c.vol > maxVol) maxVol = c.vol;
      const b = indicators.bollinger;
      if (b) {
        const u = b.upper[i];
        const l = b.lower[i];
        if (u != null && u > hi) hi = u;
        if (l != null && l < lo) lo = l;
      }
      const vm = indicators.vmc;
      if (vm) {
        const u = vm.upper[i];
        const l = vm.lower[i];
        if (u != null && u > hi) hi = u;
        if (l != null && l < lo) lo = l;
      }
      const cd = indicators.cdp?.[i];
      if (cd) {
        if (cd.ah > hi) hi = cd.ah;
        if (cd.al < lo) lo = cd.al;
      }
    }
    // FVG zones overlapping the visible window join the price range so a
    // zone price moved away from is not clipped off-screen.
    if (indicators.fvg) {
      for (const z of indicators.fvg) {
        const zEnd = z.filledIdx ?? z.expiredIdx ?? total - 1;
        if (z.startIdx >= end || zEnd < startIdx) continue;
        if (z.top > hi) hi = z.top;
        if (z.bottom < lo) lo = z.bottom;
      }
    }
    if (indicators.ob) {
      for (const z of indicators.ob) {
        const zEnd = z.filledIdx ?? z.expiredIdx ?? total - 1;
        if (z.startIdx >= end || zEnd < startIdx) continue;
        if (z.top > hi) hi = z.top;
        if (z.bottom < lo) lo = z.bottom;
      }
    }
    if (tradeMarks) {
      for (const t of tradeMarks) {
        for (const pt of [t.entry, t.exit]) {
          if (!pt || pt.idx < startIdx || pt.idx >= end) continue;
          if (pt.price > hi) hi = pt.price;
          if (pt.price < lo) lo = pt.price;
        }
      }
    }
    if (!isFinite(lo) || !isFinite(hi)) return;
    if (hi === lo) {
      hi += 1;
      lo -= 1;
    }
    const pad = (hi - lo) * 0.08;
    hi += pad;
    lo -= pad;
    const yOf = (p: number) => 5 + ((hi - p) / (hi - lo)) * (priceH - 8);
    const slot = plotW / visibleCount;
    const xOf = (i: number) => (i - startIdx) * slot + slot / 2;
    const bodyW = Math.max(1, Math.floor(slot * 0.68));

    const drawSeries = (
      series: (number | null)[],
      yMap: (v: number) => number,
      color: string,
      width = 1,
      alpha = 1,
    ) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.globalAlpha = alpha;
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i < end; i++) {
        const v = series[i];
        if (v == null) {
          started = false;
          continue;
        }
        const x = xOf(i);
        const y = yMap(v);
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1;
    };

    // Horizontal grid + price labels.
    ctx.strokeStyle = GRID;
    ctx.fillStyle = AXIS_TEXT;
    ctx.textAlign = "left";
    const gridLines = 5;
    for (let g = 0; g <= gridLines; g++) {
      const p = lo + ((hi - lo) * g) / gridLines;
      const y = yOf(p);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.fillText(Math.round(p).toLocaleString("en-US"), plotW + 6, y);
    }
    // Volume pane baseline.
    ctx.beginPath();
    ctx.moveTo(0, volTop + volH);
    ctx.lineTo(plotW, volTop + volH);
    ctx.stroke();
    if (maxVol > 0) {
      ctx.fillText(
        `量 ${Math.round(maxVol).toLocaleString("en-US")}`,
        plotW + 6,
        volTop + 6,
      );
    }

    // Session separator.
    if (separator && separator.index > startIdx && separator.index < end) {
      const x = (separator.index - startIdx) * slot;
      ctx.strokeStyle = "#39465c";
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = AXIS_TEXT;
      ctx.textAlign = "right";
      ctx.fillText(separator.leftLabel, x - 6, 10);
      ctx.textAlign = "left";
      ctx.fillText(separator.rightLabel, x + 6, 10);
    }

    // Bollinger band fill (under candles).
    const bol = indicators.bollinger;
    if (bol) {
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i < end; i++) {
        const u = bol.upper[i];
        if (u == null) continue;
        const x = xOf(i);
        if (!started) {
          ctx.moveTo(x, yOf(u));
          started = true;
        } else ctx.lineTo(x, yOf(u));
      }
      for (let i = end - 1; i >= startIdx; i--) {
        const l = bol.lower[i];
        if (l == null) continue;
        ctx.lineTo(xOf(i), yOf(l));
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(76, 195, 255, 0.07)";
      ctx.fill();
    }

    // FVG zones (under candles): blue bullish / orange bearish so they
    // never read as Taiwan up/down colors. A zone runs from its middle
    // candle to its full-fill candle, or to the right edge while unfilled.
    // Partially filled zones fade with a dashed border; a zone whose third
    // candle is still forming is provisional (dashed, translucent).
    if (indicators.fvg) {
      ctx.font = "10px ui-monospace, SFMono-Regular, Consolas, monospace";
      for (const z of indicators.fvg) {
        const zEnd = z.filledIdx ?? z.expiredIdx ?? total - 1;
        if (z.startIdx >= end || zEnd < startIdx) continue;
        const x0 = Math.max(0, (z.startIdx - startIdx) * slot);
        const x1 = Math.min(plotW, (Math.min(zEnd, end - 1) - startIdx + 1) * slot);
        if (x1 <= x0) continue;
        const yTop = yOf(z.top);
        const yBot = yOf(z.bottom);
        const bull = z.dir === "bull";
        const partial = z.touchIdx != null && z.filledIdx == null;
        const baseFill = bull ? "76,195,255" : "255,159,67";
        const fillA = z.filledIdx != null ? 0.04 : partial ? 0.06 : 0.13;
        ctx.globalAlpha = z.provisional ? 0.6 : 1;
        ctx.fillStyle = `rgba(${baseFill},${fillA})`;
        ctx.fillRect(x0, yTop, x1 - x0, Math.max(1, yBot - yTop));
        ctx.strokeStyle = `rgba(${baseFill},${z.filledIdx != null ? 0.35 : 0.8})`;
        if (partial || z.provisional) ctx.setLineDash([4, 3]);
        ctx.strokeRect(x0 + 0.5, yTop + 0.5, x1 - x0 - 1, Math.max(1, yBot - yTop) - 1);
        ctx.setLineDash([]);
        if (x1 - x0 > 52) {
          ctx.fillStyle = `rgba(${baseFill},0.95)`;
          ctx.textAlign = "left";
          const label = `${bull ? "Bull" : "Bear"} FVG ${Math.round(z.size)}`;
          const ly = yTop > 12 ? yTop - 5 : yBot + 11;
          ctx.fillText(label, x0 + 3, ly);
        }
        ctx.globalAlpha = 1;
      }
      ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
    }

    // Order Blocks (under candles, after FVG): visually distinct from FVG —
    // a THICK solid border with a much lighter fill, versus FVG's soft fill
    // and thin border. Same blue/orange direction colors. A mitigated block
    // fades like a filled FVG; a provisional one (displacement candle still
    // forming) is dashed and translucent.
    if (indicators.ob) {
      ctx.font = "10px ui-monospace, SFMono-Regular, Consolas, monospace";
      for (const z of indicators.ob) {
        const zEnd = z.filledIdx ?? z.expiredIdx ?? total - 1;
        if (z.startIdx >= end || zEnd < startIdx) continue;
        const x0 = Math.max(0, (z.startIdx - startIdx) * slot);
        const x1 = Math.min(plotW, (Math.min(zEnd, end - 1) - startIdx + 1) * slot);
        if (x1 <= x0) continue;
        const yTop = yOf(z.top);
        const yBot = yOf(z.bottom);
        const bull = z.dir === "bull";
        const partial = z.touchIdx != null && z.filledIdx == null;
        const baseFill = bull ? "76,195,255" : "255,159,67";
        const fillA = z.filledIdx != null ? 0.03 : partial ? 0.05 : 0.07;
        ctx.globalAlpha = z.provisional ? 0.6 : 1;
        ctx.fillStyle = `rgba(${baseFill},${fillA})`;
        ctx.fillRect(x0, yTop, x1 - x0, Math.max(1, yBot - yTop));
        ctx.strokeStyle = `rgba(${baseFill},${z.filledIdx != null ? 0.4 : 0.95})`;
        ctx.lineWidth = 2.5;
        if (partial || z.provisional) ctx.setLineDash([5, 3]);
        ctx.strokeRect(x0 + 1, yTop + 1, x1 - x0 - 2, Math.max(1, yBot - yTop) - 2);
        ctx.setLineDash([]);
        ctx.lineWidth = 1;
        if (x1 - x0 > 52) {
          ctx.fillStyle = `rgba(${baseFill},0.95)`;
          ctx.textAlign = "left";
          const label = `${bull ? "Bull" : "Bear"} OB`;
          const ly = yTop > 12 ? yTop - 5 : yBot + 11;
          ctx.fillText(label, x0 + 3, ly);
        }
        ctx.globalAlpha = 1;
      }
      ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
    }

    // VuManChu range-filter band fill.
    const vmc = indicators.vmc;
    if (vmc) {
      ctx.beginPath();
      let started = false;
      for (let i = startIdx; i < end; i++) {
        const u = vmc.upper[i];
        if (u == null) continue;
        const x = xOf(i);
        if (!started) {
          ctx.moveTo(x, yOf(u));
          started = true;
        } else ctx.lineTo(x, yOf(u));
      }
      for (let i = end - 1; i >= startIdx; i--) {
        const l = vmc.lower[i];
        if (l == null) continue;
        ctx.lineTo(xOf(i), yOf(l));
      }
      ctx.closePath();
      ctx.fillStyle = "rgba(240, 185, 11, 0.05)";
      ctx.fill();
      drawSeries(vmc.upper as (number | null)[], yOf, "rgba(139,152,169,0.5)");
      drawSeries(vmc.lower as (number | null)[], yOf, "rgba(139,152,169,0.5)");
    }

    // CDP step lines: one segment per candle (constant across a replay day,
    // a staircase on the daily timeframe).
    if (indicators.cdp) {
      const cdpArr = indicators.cdp;
      ctx.lineWidth = 1;
      for (const key of CDP_KEYS) {
        ctx.strokeStyle = CDP_COLORS[key];
        ctx.globalAlpha = 0.75;
        ctx.beginPath();
        for (let i = startIdx; i < end; i++) {
          const lv = cdpArr[i];
          if (!lv) continue;
          const y = yOf(lv[key]);
          const x0 = (i - startIdx) * slot;
          ctx.moveTo(x0, y);
          ctx.lineTo(x0 + slot, y);
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      // Labels: if the visible CDP is constant (intraday), label each line
      // at the left with name + value; otherwise label the last segment.
      const firstLv = cdpArr[startIdx];
      const lastLv = cdpArr[end - 1];
      const constant =
        firstLv && lastLv && CDP_KEYS.every((k) => firstLv[k] === lastLv[k]);
      ctx.textAlign = "left";
      if (constant && firstLv) {
        for (const key of CDP_KEYS) {
          const y = yOf(firstLv[key]);
          ctx.fillStyle = CDP_COLORS[key];
          ctx.fillText(
            `${key.toUpperCase()} ${Math.round(firstLv[key]).toLocaleString("en-US")}`,
            4,
            Math.max(7, y - 7),
          );
        }
      } else if (lastLv) {
        for (const key of CDP_KEYS) {
          const y = yOf(lastLv[key]);
          ctx.fillStyle = CDP_COLORS[key];
          ctx.fillText(key.toUpperCase(), Math.max(4, xOf(end - 1) - slot / 2 + 2), Math.max(7, y - 7));
        }
      }
    }

    // Candles + volume bars.
    for (let i = startIdx; i < end; i++) {
      const c = candles[i];
      if (!c) continue;
      const up = c.close >= c.open;
      const color = up ? UP : DOWN;
      const x = xOf(i);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, yOf(c.high));
      ctx.lineTo(x, yOf(c.low));
      ctx.stroke();
      const yO = yOf(c.open);
      const yC = yOf(c.close);
      const top = Math.min(yO, yC);
      const hgt = Math.max(1, Math.abs(yC - yO));
      ctx.fillRect(x - bodyW / 2, top, bodyW, hgt);
      if (maxVol > 0) {
        const vh = (c.vol / maxVol) * volH;
        ctx.globalAlpha = 0.55;
        ctx.fillRect(x - bodyW / 2, volTop + volH - vh, bodyW, vh);
        ctx.globalAlpha = 1;
      }
    }

    // Bollinger lines over candles.
    if (bol) {
      drawSeries(bol.mid, yOf, "rgba(76,195,255,0.85)");
      drawSeries(bol.upper, yOf, "rgba(76,195,255,0.45)");
      drawSeries(bol.lower, yOf, "rgba(76,195,255,0.45)");
    }

    // VuManChu filter line: thick, colored by direction.
    if (vmc) {
      ctx.lineWidth = 3;
      ctx.globalAlpha = 0.7;
      for (let i = Math.max(startIdx, 1); i < end; i++) {
        const f0 = vmc.filt[i - 1];
        const f1 = vmc.filt[i];
        if (f0 == null || f1 == null) continue;
        const dir = vmc.fdir[i] ?? 0;
        ctx.strokeStyle = dir > 0 ? "#05ff9b" : dir < 0 ? "#ff0583" : "#8b98a9";
        ctx.beginPath();
        ctx.moveTo(xOf(i - 1), yOf(f0));
        ctx.lineTo(xOf(i), yOf(f1));
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      ctx.lineWidth = 1;

      // Buy / Sell labels, strictly alternating (state machine upstream).
      ctx.font = "bold 10px ui-monospace, SFMono-Regular, Consolas, monospace";
      ctx.textAlign = "center";
      for (let i = startIdx; i < end; i++) {
        const sig = vmc.signals[i];
        if (!sig) continue;
        const c = candles[i];
        if (!c) continue;
        const forming = indicators.formingLast && i === total - 1;
        const x = xOf(i);
        const isBuy = sig === "buy";
        const y = isBuy ? yOf(c.low) + 14 : yOf(c.high) - 14;
        const w = 30;
        const h = 14;
        ctx.globalAlpha = forming ? 0.55 : 1;
        if (forming) {
          ctx.strokeStyle = isBuy ? "#05ff9b" : "#ff0583";
          ctx.strokeRect(x - w / 2, y - h / 2, w, h);
          ctx.fillStyle = isBuy ? "#05ff9b" : "#ff0583";
        } else {
          ctx.fillStyle = isBuy ? "#0a9d6c" : "#c2185b";
          ctx.fillRect(x - w / 2, y - h / 2, w, h);
          ctx.fillStyle = "#ffffff";
        }
        ctx.fillText(isBuy ? "Buy" : "Sell", x, y + 0.5);
        ctx.globalAlpha = 1;
      }
      ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
    }

    // MA lines.
    maSeries.forEach((series, sIdx) => {
      if (!series) return;
      drawSeries(series, yOf, MA_COLORS[sIdx] ?? "#fff");
    });

    // Big-order marks (tick-rule direction): dots at the trade price,
    // red = estimated buyer-initiated, green = seller-initiated, sized
    // by volume. Only ticks at or before the replay cursor are passed in.
    if (indicators.bigOrders) {
      for (const o of indicators.bigOrders) {
        if (o.idx < startIdx || o.idx >= end) continue;
        const r = Math.max(2, Math.min(7, 1.2 + Math.sqrt(o.vol) * 0.5));
        ctx.beginPath();
        ctx.arc(xOf(o.idx), yOf(o.price), r, 0, Math.PI * 2);
        ctx.fillStyle =
          o.dir > 0
            ? "rgba(232,69,44,0.75)"
            : o.dir < 0
              ? "rgba(31,170,107,0.75)"
              : "rgba(139,152,169,0.75)";
        ctx.fill();
      }
    }

    // Trade-journal marks: entry triangle (long = red up-triangle below the
    // candle, short = green down-triangle above it), exit as a circled X,
    // a dashed connector between entry and exit, and the net-PnL label.
    if (tradeMarks) {
      ctx.font = "bold 10px ui-monospace, SFMono-Regular, Consolas, monospace";
      for (const t of tradeMarks) {
        const e = t.entry && t.entry.idx >= startIdx && t.entry.idx < end ? t.entry : null;
        const x = t.exit && t.exit.idx >= startIdx && t.exit.idx < end ? t.exit : null;
        if (e && x) {
          const profit = t.label != null && !t.label.startsWith("-");
          ctx.strokeStyle = profit ? "rgba(232,69,44,0.65)" : "rgba(31,170,107,0.65)";
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(xOf(e.idx), yOf(e.price));
          ctx.lineTo(xOf(x.idx), yOf(x.price));
          ctx.stroke();
          ctx.setLineDash([]);
        }
        if (e) {
          const c = candles[e.idx];
          const ex = xOf(e.idx);
          ctx.fillStyle = e.side === "long" ? UP : DOWN;
          ctx.beginPath();
          if (e.side === "long") {
            const yTip = yOf(c ? c.low : e.price) + 5;
            ctx.moveTo(ex, yTip);
            ctx.lineTo(ex - 6, yTip + 9);
            ctx.lineTo(ex + 6, yTip + 9);
          } else {
            const yTip = yOf(c ? c.high : e.price) - 5;
            ctx.moveTo(ex, yTip);
            ctx.lineTo(ex - 6, yTip - 9);
            ctx.lineTo(ex + 6, yTip - 9);
          }
          ctx.closePath();
          ctx.fill();
        }
        if (x) {
          const xx = xOf(x.idx);
          const xy = yOf(x.price);
          ctx.strokeStyle = AMBER;
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(xx, xy, 6, 0, Math.PI * 2);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(xx - 3.4, xy - 3.4);
          ctx.lineTo(xx + 3.4, xy + 3.4);
          ctx.moveTo(xx + 3.4, xy - 3.4);
          ctx.lineTo(xx - 3.4, xy + 3.4);
          ctx.stroke();
          ctx.lineWidth = 1;
        }
        if (t.label) {
          const anchor = x ?? e;
          if (anchor) {
            const lx = xOf(anchor.idx);
            const ly = yOf(anchor.price);
            ctx.fillStyle = t.label.startsWith("-") ? DOWN : UP;
            ctx.textAlign = lx > plotW - 130 ? "right" : "left";
            ctx.fillText(t.label, lx + (ctx.textAlign === "left" ? 9 : -9), ly - 12);
          }
        }
      }
      ctx.font = "11px ui-monospace, SFMono-Regular, Consolas, monospace";
    }

    // Live price line.
    if (lastPrice != null && lastPrice >= lo && lastPrice <= hi) {
      const y = yOf(lastPrice);
      ctx.strokeStyle = AMBER;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = AMBER;
      ctx.fillRect(plotW + 1, y - 8, axisW - 2, 16);
      ctx.fillStyle = "#0a0e14";
      ctx.textAlign = "left";
      ctx.fillText(Math.round(lastPrice).toLocaleString("en-US"), plotW + 6, y);
    }

    // ---- Sub-panes (KD / MACD / RSI) --------------------------------------
    const focusIdx = hover != null && hover >= 0 && hover < total ? hover : end - 1;
    let paneTop = volTop + volH + 4;
    for (const key of subKeys) {
      const top = paneTop;
      const h = subH;
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(0, top);
      ctx.lineTo(plotW, top);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, top + h);
      ctx.lineTo(plotW, top + h);
      ctx.stroke();

      if (key === "delta" && indicators.flow) {
        const f = indicators.flow;
        let maxAbs = 0;
        let cLo = Infinity;
        let cHi = -Infinity;
        for (let i = startIdx; i < end; i++) {
          const d = f.delta[i];
          if (d != null && Math.abs(d) > maxAbs) maxAbs = Math.abs(d);
          const c = f.cvd[i];
          if (c != null) {
            if (c < cLo) cLo = c;
            if (c > cHi) cHi = c;
          }
        }
        ctx.fillStyle = AXIS_TEXT;
        ctx.textAlign = "left";
        if (maxAbs > 0) {
          const midY = top + h / 2;
          const yBar = (v: number) => midY - (v / maxAbs) * (h / 2 - 6);
          ctx.strokeStyle = GRID;
          ctx.beginPath();
          ctx.moveTo(0, midY);
          ctx.lineTo(plotW, midY);
          ctx.stroke();
          // Delta bars: positive red, negative green (Taiwan convention).
          for (let i = startIdx; i < end; i++) {
            const d = f.delta[i];
            if (d == null || d === 0) continue;
            ctx.fillStyle = d > 0 ? UP : DOWN;
            ctx.globalAlpha = 0.8;
            const y0 = yBar(0);
            const y1 = yBar(d);
            ctx.fillRect(
              xOf(i) - bodyW / 2,
              Math.min(y0, y1),
              bodyW,
              Math.max(1, Math.abs(y1 - y0)),
            );
            ctx.globalAlpha = 1;
          }
          // CVD line on its own scale (cumulative delta, amber).
          if (isFinite(cLo) && isFinite(cHi)) {
            if (cHi === cLo) {
              cHi += 1;
              cLo -= 1;
            }
            const padC = (cHi - cLo) * 0.08;
            const hiC = cHi + padC;
            const loC = cLo - padC;
            const yCvd = (v: number) => top + h - ((v - loC) / (hiC - loC)) * h;
            drawSeries(f.cvd, yCvd, "#f0b90b", 1.5);
          }
          ctx.fillText(`Δ ${Math.round(maxAbs).toLocaleString("en-US")}`, plotW + 6, top + 6);
          const fd = f.delta[focusIdx];
          const fb = f.buy[focusIdx];
          const fs = f.sell[focusIdx];
          const fc = f.cvd[focusIdx];
          const sgn = (v: number | null | undefined) =>
            v == null ? "—" : (v > 0 ? "+" : "") + Math.round(v).toLocaleString("en-US");
          ctx.fillText(
            `訂單流Δ ${sgn(fd)}  買 ${fb != null ? Math.round(fb).toLocaleString("en-US") : "—"}  賣 ${fs != null ? Math.round(fs).toLocaleString("en-US") : "—"}  CVD ${sgn(fc)}（tick rule 估算）`,
            4,
            top + 7,
          );
        } else {
          ctx.fillText("訂單流Δ：此刻度無 tick 估算資料", 4, top + 7);
        }
      } else if (key === "kd" && indicators.kd) {
        const yMap = (v: number) => top + h - (Math.max(0, Math.min(100, v)) / 100) * h;
        ctx.strokeStyle = GRID;
        ctx.setLineDash([3, 4]);
        for (const ref of [20, 80]) {
          ctx.beginPath();
          ctx.moveTo(0, yMap(ref));
          ctx.lineTo(plotW, yMap(ref));
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.fillStyle = AXIS_TEXT;
        ctx.textAlign = "left";
        ctx.fillText("80", plotW + 6, yMap(80));
        ctx.fillText("20", plotW + 6, yMap(20));
        drawSeries(indicators.kd.k, yMap, "#f0b90b");
        drawSeries(indicators.kd.d, yMap, "#4cc3ff");
        const kv = indicators.kd.k[focusIdx];
        const dv = indicators.kd.d[focusIdx];
        ctx.fillStyle = AXIS_TEXT;
        ctx.fillText(
          `KD  K ${kv != null ? kv.toFixed(1) : "—"}  D ${dv != null ? dv.toFixed(1) : "—"}`,
          4,
          top + 7,
        );
      } else if (key === "rsi" && indicators.rsi) {
        const rsiArr = indicators.rsi;
        const yMap = (v: number) => top + h - (Math.max(0, Math.min(100, v)) / 100) * h;
        ctx.strokeStyle = GRID;
        ctx.setLineDash([3, 4]);
        for (const ref of [30, 50, 70]) {
          ctx.beginPath();
          ctx.moveTo(0, yMap(ref));
          ctx.lineTo(plotW, yMap(ref));
          ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.fillStyle = AXIS_TEXT;
        ctx.textAlign = "left";
        ctx.fillText("70", plotW + 6, yMap(70));
        ctx.fillText("30", plotW + 6, yMap(30));
        drawSeries(rsiArr, yMap, "#c586ff");
        const rv = rsiArr[focusIdx];
        ctx.fillStyle = AXIS_TEXT;
        ctx.fillText(`RSI  ${rv != null ? rv.toFixed(1) : "—"}`, 4, top + 7);
      } else if (key === "macd" && indicators.macd) {
        const m = indicators.macd;
        let mLo = Infinity;
        let mHi = -Infinity;
        for (let i = startIdx; i < end; i++) {
          for (const v of [m.dif[i], m.signal[i], m.hist[i]]) {
            if (v == null) continue;
            if (v < mLo) mLo = v;
            if (v > mHi) mHi = v;
          }
        }
        if (isFinite(mLo) && isFinite(mHi)) {
          const ext = Math.max(Math.abs(mLo), Math.abs(mHi), 1) * 1.1;
          const yMap = (v: number) => top + h / 2 - (v / ext) * (h / 2 - 2);
          ctx.strokeStyle = GRID;
          ctx.beginPath();
          ctx.moveTo(0, yMap(0));
          ctx.lineTo(plotW, yMap(0));
          ctx.stroke();
          // Histogram: red positive, green negative (Taiwan convention).
          for (let i = startIdx; i < end; i++) {
            const hv = m.hist[i];
            if (hv == null) continue;
            ctx.fillStyle = hv >= 0 ? UP : DOWN;
            ctx.globalAlpha = 0.65;
            const y0 = yMap(0);
            const y1 = yMap(hv);
            ctx.fillRect(xOf(i) - bodyW / 2, Math.min(y0, y1), bodyW, Math.max(1, Math.abs(y1 - y0)));
            ctx.globalAlpha = 1;
          }
          drawSeries(m.dif, yMap, "#f0b90b");
          drawSeries(m.signal, yMap, "#4cc3ff");
          ctx.fillStyle = AXIS_TEXT;
          ctx.textAlign = "left";
          ctx.fillText(ext.toFixed(1), plotW + 6, top + 6);
          ctx.fillText((-ext).toFixed(1), plotW + 6, top + h - 6);
          const dv = m.dif[focusIdx];
          const sv = m.signal[focusIdx];
          const hv = m.hist[focusIdx];
          ctx.fillText(
            `MACD  DIF ${dv != null ? dv.toFixed(1) : "—"}  MACD ${sv != null ? sv.toFixed(1) : "—"}  柱 ${hv != null ? hv.toFixed(1) : "—"}`,
            4,
            top + 7,
          );
        }
      }
      paneTop += subH + 4;
    }

    // X labels.
    ctx.fillStyle = AXIS_TEXT;
    ctx.textAlign = "center";
    const step = Math.max(1, Math.ceil(visibleCount / 6));
    for (let i = startIdx; i < end; i++) {
      if (i % step !== 0) continue;
      const label = labels[i];
      if (label) ctx.fillText(label, xOf(i), plotH + 11);
    }

    // Crosshair.
    if (hover != null && hover >= startIdx && hover < end) {
      const x = xOf(hover);
      ctx.strokeStyle = "#5a6b84";
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, plotH);
      ctx.stroke();
      if (crossY != null && crossY <= plotH) {
        ctx.beginPath();
        ctx.moveTo(0, crossY);
        ctx.lineTo(plotW, crossY);
        ctx.stroke();
        const p = hi - ((crossY - 5) / (priceH - 8)) * (hi - lo);
        if (crossY <= priceH) {
          ctx.fillStyle = "#39465c";
          ctx.fillRect(plotW + 1, crossY - 8, axisW - 2, 16);
          ctx.fillStyle = "#d6dde7";
          ctx.textAlign = "left";
          ctx.fillText(Math.round(p).toLocaleString("en-US"), plotW + 6, crossY);
        }
      }
      ctx.setLineDash([]);
      ctx.strokeStyle = "#5a6b84";
      ctx.strokeRect(x - slot / 2, 0, slot, plotH);
    }
  });

  const toLocal = (e: React.PointerEvent) => {
    const rect = wrapRef.current?.getBoundingClientRect();
    return { x: e.clientX - (rect?.left ?? 0), y: e.clientY - (rect?.top ?? 0) };
  };

  const indexAtX = (x: number) => {
    const axisW = 58;
    const plotW = size.w - axisW;
    if (plotW <= 0) return null;
    const slot = plotW / visibleCount;
    const idx = startIdx + Math.floor(x / slot);
    return idx >= 0 && idx < total ? idx : null;
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    pointersRef.current.set(e.pointerId, toLocal(e));
    if (pointersRef.current.size === 1) {
      const p = toLocal(e);
      dragRef.current = { lastX: p.x, moved: false };
    } else if (pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const a = pts[0];
      const b = pts[1];
      if (a && b) {
        pinchRef.current = {
          dist: Math.hypot(a.x - b.x, a.y - b.y),
          count: visibleCount,
        };
      }
      dragRef.current = null;
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const p = toLocal(e);
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, p);
    }
    if (pinchRef.current && pointersRef.current.size === 2) {
      const pts = [...pointersRef.current.values()];
      const a = pts[0];
      const b = pts[1];
      if (a && b) {
        const dist = Math.hypot(a.x - b.x, a.y - b.y);
        if (dist > 0) {
          const next = Math.round(
            Math.min(2000, Math.max(5, pinchRef.current.count * (pinchRef.current.dist / dist))),
          );
          setVisibleCount(next);
        }
      }
      return;
    }
    if (dragRef.current && pointersRef.current.size === 1) {
      const axisW = 58;
      const plotW = Math.max(1, size.w - axisW);
      const slot = plotW / visibleCount;
      const dx = p.x - dragRef.current.lastX;
      if (Math.abs(dx) >= 1) {
        dragRef.current.moved = true;
        dragRef.current.lastX = p.x;
        const shift = Math.round(dx / slot);
        if (shift !== 0) {
          dragRef.current.lastX = p.x - (dx - shift * slot);
          setStartIdx((s) => {
            const next = Math.min(maxStart, Math.max(0, s - shift));
            pinnedRef.current = next >= maxStart;
            return next;
          });
        }
      }
      return;
    }
    const idx = indexAtX(p.x);
    onHover(idx);
    setCrossY(p.y);
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (pointersRef.current.size === 0) dragRef.current = null;
  };

  const handleWheel = (e: React.WheelEvent) => {
    const p = toLocal(e as unknown as React.PointerEvent);
    const idx = indexAtX(p.x) ?? total - 1;
    const factor = e.deltaY > 0 ? 1.2 : 1 / 1.2;
    setVisibleCount((count) => {
      const next = Math.round(Math.min(2000, Math.max(5, count * factor)));
      const ratio = count === 0 ? 0 : (idx - startIdx) / count;
      const nextStart = Math.round(idx - ratio * next);
      setStartIdx(() => {
        const clamped = Math.min(Math.max(0, total - next), Math.max(0, nextStart));
        pinnedRef.current = clamped >= Math.max(0, total - next);
        return clamped;
      });
      return next;
    });
  };

  const resetView = () => {
    pinnedRef.current = true;
    setVisibleCount(initialVisible);
    setStartIdx(Math.max(0, total - initialVisible));
  };

  return (
    <div className="relative">
      <div
        ref={wrapRef}
        className="w-full touch-none select-none overflow-hidden rounded-md border border-[var(--border)] bg-[var(--bg)]"
        style={{ height: `calc(46vh + ${subCount * 84}px)`, minHeight: 300 + subCount * 84 }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onPointerLeave={() => {
          onHover(null);
          setCrossY(null);
        }}
        onWheel={handleWheel}
      >
        <canvas ref={canvasRef} style={{ width: size.w, height: size.h }} />
      </div>
      <button
        type="button"
        aria-label="重置檢視"
        onClick={resetView}
        className="absolute right-2 top-2 rounded border border-[var(--border)] bg-[var(--surface)] px-2 py-1 text-xs text-[var(--dim)] hover:text-[var(--text)]"
      >
        重置檢視
      </button>
      {indicators.dashboard && (
        <div
          className={`absolute z-10 rounded border border-[var(--border)] bg-[var(--surface)]/90 font-[ui-monospace,SFMono-Regular,Consolas,monospace] text-[11px] leading-relaxed text-[var(--text)] backdrop-blur-sm ${
            indicators.dashboard.position === "tr"
              ? "right-2 top-11"
              : indicators.dashboard.position === "tl"
                ? "left-2 top-2"
                : indicators.dashboard.position === "br"
                  ? "bottom-8 right-2"
                  : "bottom-8 left-2"
          }`}
          aria-label="FVG 與 Order Block 儀表板"
        >
          <button
            type="button"
            aria-expanded={!dashCollapsed}
            aria-label="收合或展開儀表板"
            onClick={() => setDashCollapsed((v) => !v)}
            className="flex w-full items-center justify-between gap-3 px-2 py-1 font-semibold"
          >
            <span>未回補區間</span>
            <span className="text-[var(--dim)]">{dashCollapsed ? "▸" : "▾"}</span>
          </button>
          {!dashCollapsed && (
            <div className="px-2 pb-1.5">
              <div className="flex justify-between gap-4">
                <span className="text-[#4cc3ff]">Bull FVG</span>
                <span>{indicators.dashboard.bullFvg}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-[#ff9f43]">Bear FVG</span>
                <span>{indicators.dashboard.bearFvg}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-[#4cc3ff]">Bull OB</span>
                <span>{indicators.dashboard.bullOb}</span>
              </div>
              <div className="flex justify-between gap-4">
                <span className="text-[#ff9f43]">Bear OB</span>
                <span>{indicators.dashboard.bearOb}</span>
              </div>
              <div className="mt-0.5 flex justify-between gap-4 border-t border-[var(--border)] pt-0.5 font-semibold">
                <span>總數</span>
                <span>{indicators.dashboard.total}</span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
