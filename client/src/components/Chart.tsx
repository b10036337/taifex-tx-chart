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
  type KdResult,
  type MacdResult,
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

export interface IndicatorData {
  bollinger: BollingerResult | null;
  cdp: (CdpLevels | null)[] | null;
  vmc: VmcResult | null;
  kd: KdResult | null;
  macd: MacdResult | null;
  rsi: (number | null)[] | null;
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
}

interface Size {
  w: number;
  h: number;
}

type SubKey = "kd" | "macd" | "rsi";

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
}: ChartProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState<Size>({ w: 0, h: 0 });
  const [visibleCount, setVisibleCount] = useState(initialVisible);
  const [startIdx, setStartIdx] = useState(0);
  const [crossY, setCrossY] = useState<number | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const dragRef = useRef<{ lastX: number; moved: boolean } | null>(null);
  const pinchRef = useRef<{ dist: number; count: number } | null>(null);
  const pinnedRef = useRef(true);

  const total = candles.length;
  const maxStart = Math.max(0, total - visibleCount);

  const subKeys: SubKey[] = [];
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

      if (key === "kd" && indicators.kd) {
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
    </div>
  );
}
