// Trade journal （流水帳） panel — READ-ONLY record view. Manual entry was
// retired by the user ("不用手動交易"): rows now come from the Swing-signal
// backtest (source=backtest) plus any legacy manual/replay rows, which stay
// listed for reference. This panel provides filters, CSV export (all rows
// or backtest-only), the per-trade table, and row deletion for cleanup.
// Aggregate statistics (total PnL / win rate / profit factor / max
// drawdown / equity curve) live ONLY in the backtest report above — the
// user asked to drop the duplicate stats block that used to sit here, so
// this panel stays a pure record list whose per-row net PnL sums to the
// report's total. All PnL shown for closed trades is the server-computed
// value; floating PnL for still-open legacy trades is derived here from
// the chart's current price with the same formula the server applies.

import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { api, type ApiResponse } from "../api";
import { fmtPrice, fmtSigned } from "../lib/market";

export type Trade = ApiResponse<typeof api, "listTrades">["trades"][number];

const MONO = "font-[ui-monospace,SFMono-Regular,Consolas,monospace] tabular-nums";

const CSV_COLUMNS = [
  "id", "symbol", "contract", "side", "qty", "entry_time", "entry_price",
  "exit_time", "exit_price", "point_value", "fee_per_side", "tax_rate",
  "gross_pnl_points", "gross_pnl_twd", "fees_twd", "tax_twd", "net_pnl_twd",
  "note", "source", "created_at", "updated_at",
] as const;

function csvEscape(v: string | number | null): string {
  if (v == null) return "";
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
}

function tradesToCsv(trades: Trade[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const t of trades) {
    const vals: Record<(typeof CSV_COLUMNS)[number], string | number | null> = {
      id: t.id, symbol: t.symbol, contract: t.contract, side: t.side, qty: t.qty,
      entry_time: t.entryTime, entry_price: t.entryPrice,
      exit_time: t.exitTime, exit_price: t.exitPrice,
      point_value: t.pointValue, fee_per_side: t.feePerSide, tax_rate: t.taxRate,
      gross_pnl_points: t.grossPnlPoints, gross_pnl_twd: t.grossPnlTwd,
      fees_twd: t.feesTwd, tax_twd: t.taxTwd, net_pnl_twd: t.netPnlTwd,
      note: t.note, source: t.source, created_at: t.createdAt, updated_at: t.updatedAt,
    };
    lines.push(CSV_COLUMNS.map((c) => csvEscape(vals[c])).join(","));
  }
  return lines.join("\n");
}

function downloadCsv(name: string, content: string) {
  const url = URL.createObjectURL(new Blob(["\uFEFF" + content], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** "2026-12-11T09:30:05+08:00" -> "2026-12-11 09:30:05" — full date and
 * time to the second (tick-level entry/exit), wall clock as stored. */
const fmtTime = (iso: string) => `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;

/** Holding time between entry and exit: "55 分鐘" / "2 小時 5 分" / "1 天 3 小時". */
function fmtDuration(entryIso: string, exitIso: string): string {
  const ms = Date.parse(exitIso) - Date.parse(entryIso);
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const totalMin = Math.floor(ms / 60000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days} 天 ${hours} 小時`;
  if (hours > 0) return `${hours} 小時 ${mins} 分`;
  return `${mins} 分鐘`;
}

function floatingPoints(t: Trade, price: number): number {
  return (t.side === "long" ? 1 : -1) * (price - t.entryPrice) * t.qty;
}
function floatingNet(t: Trade, price: number): number {
  const gross = floatingPoints(t, price) * t.pointValue;
  const fees = t.feePerSide * t.qty * 2;
  const tax = (t.entryPrice + price) * t.pointValue * t.qty * t.taxRate;
  return gross - fees - tax;
}

/** Backtest notes read "Swing Buy 進場；出場：反向訊號" — the table's
 * 出場原因 column shows just the reason; any other note passes through. */
function exitReason(note: string): string {
  if (!note) return "—";
  const m = /出場：([^；]+)/.exec(note);
  return m?.[1]?.trim() ?? note;
}

const pnlColor = (v: number) => (v > 0 ? "text-[#e8452c]" : v < 0 ? "text-[#1faa6b]" : "text-[var(--dim)]");
const fmtTwd = (v: number) => `${fmtSigned(Math.round(v * 100) / 100)} 元`;

const SOURCE_LABEL: Record<Trade["source"], string> = {
  manual: "手動",
  replay: "重播",
  backtest: "回測",
};

export function TradeJournal({
  trades,
  markPrice,
}: {
  trades: Trade[];
  markPrice: number | null;
}) {
  const queryClient = useQueryClient();
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);

  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [sideFilter, setSideFilter] = useState<"all" | "long" | "short">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "open" | "closed">("all");
  const [sourceFilter, setSourceFilter] = useState<"all" | Trade["source"]>("all");

  const invalidate = () => void queryClient.invalidateQueries({ queryKey: ["trades"] });
  const onErr = (e: unknown) => setActionError(e instanceof Error ? e.message : String(e));

  const deleteMut = useMutation({
    mutationFn: async (id: number) => await api.deleteTrade({ id }),
    onSuccess: () => {
      setActionError(null);
      setConfirmDeleteId(null);
      invalidate();
    },
    onError: onErr,
  });

  const backtestTrades = useMemo(() => trades.filter((t) => t.source === "backtest"), [trades]);

  const filtered = useMemo(
    () =>
      trades.filter((t) => {
        const d = t.entryTime.slice(0, 10);
        if (fromDate && d < fromDate) return false;
        if (toDate && d > toDate) return false;
        if (sideFilter !== "all" && t.side !== sideFilter) return false;
        if (statusFilter === "open" && t.exitTime != null) return false;
        if (statusFilter === "closed" && t.exitTime == null) return false;
        if (sourceFilter !== "all" && t.source !== sourceFilter) return false;
        return true;
      }),
    [trades, fromDate, toDate, sideFilter, statusFilter, sourceFilter],
  );

  const inputCls =
    "min-h-9 rounded border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-sm text-[var(--text)]";

  return (
    <section className="rounded-md border border-[var(--border)] bg-[var(--surface)] p-3" aria-label="交易紀錄流水帳">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-[var(--text)]">交易紀錄流水帳</h2>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => downloadCsv("tx-trades.csv", tradesToCsv(trades))}
            className="flex min-h-9 items-center gap-1.5 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--text)]"
          >
            <Download size={14} /> 匯出 CSV（全部 {trades.length} 筆）
          </button>
          <button
            type="button"
            onClick={() => downloadCsv("tx-trades-backtest.csv", tradesToCsv(backtestTrades))}
            className="flex min-h-9 items-center gap-1.5 rounded border border-[var(--border)] px-2.5 text-xs text-[var(--text)]"
          >
            <Download size={14} /> 匯出 CSV（僅回測 {backtestTrades.length} 筆）
          </button>
        </div>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        紀錄由 Swing 訊號回測自動產生（來源＝回測）；早期手動／重播紀錄保留供對照。
        損益由伺服器統一計算：每點 NT$200、手續費與期交稅依各筆紀錄的參數
        （期交稅以成交金額進出場各課一次）。未平倉的舊紀錄以圖表目前價顯示浮動損益。
      </p>
      {actionError && <p className="mt-2 text-sm text-[#e8452c]">操作失敗：{actionError}</p>}

      {/* Filters */}
      <div className="mt-3 flex flex-wrap items-end gap-2 text-xs text-[var(--dim)]">
        <label className="flex flex-col gap-1">
          進場日期（起）
          <input aria-label="篩選起始日期" type="date" className={`${inputCls} ${MONO}`} value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          進場日期（迄）
          <input aria-label="篩選結束日期" type="date" className={`${inputCls} ${MONO}`} value={toDate} onChange={(e) => setToDate(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          方向
          <select aria-label="篩選方向" className={inputCls} value={sideFilter} onChange={(e) => setSideFilter(e.target.value as typeof sideFilter)}>
            <option value="all">全部</option>
            <option value="long">多單</option>
            <option value="short">空單</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          狀態
          <select aria-label="篩選平倉狀態" className={inputCls} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}>
            <option value="all">全部</option>
            <option value="closed">已平倉</option>
            <option value="open">未平倉</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          來源
          <select aria-label="篩選來源" className={inputCls} value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value as typeof sourceFilter)}>
            <option value="all">全部</option>
            <option value="backtest">回測</option>
            <option value="replay">重播</option>
            <option value="manual">手動</option>
          </select>
        </label>
        <span>顯示 {filtered.length} / {trades.length} 筆</span>
      </div>

      {/* Rows: one table row per trade, full entry/exit timestamps.
          Aggregate statistics intentionally live only in the backtest
          report above (removed here at the user's request). */}
      {filtered.length === 0 ? (
        <p className="mt-3 text-sm text-[var(--dim)]">
          {trades.length === 0
            ? "尚無交易紀錄。開啟頁面時會自動在伺服器端執行預設回測並寫入這裡；若仍未出現，請查看上方回測報告區的自動執行狀態並按「重新嘗試自動回測」。"
            : "目前篩選條件下沒有交易紀錄。"}
        </p>
      ) : (
        <div className="mt-3 max-h-[70vh] overflow-auto rounded border border-[var(--border)]">
          <table className={`w-full min-w-[1150px] border-collapse text-sm ${MONO}`}>
            <thead>
              <tr className="text-left text-xs text-[var(--dim)]">
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">#</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">進場時間</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">出場時間</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">持倉時長</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">方向</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">合約</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right font-normal whitespace-nowrap">口數</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right font-normal whitespace-nowrap">進場價</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right font-normal whitespace-nowrap">出場價</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right font-normal whitespace-nowrap">損益點數</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 text-right font-normal whitespace-nowrap">淨損益</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">出場原因／備註</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap">來源</th>
                <th scope="col" className="sticky top-0 z-10 border-b border-[var(--border)] bg-[var(--surface)] px-2 py-2 font-normal whitespace-nowrap"><span className="sr-only">操作</span></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((t, i) => {
                const open = t.exitTime == null;
                const fPts = open && markPrice != null ? floatingPoints(t, markPrice) : null;
                const fNet = open && markPrice != null ? floatingNet(t, markPrice) : null;
                const pts = open ? fPts : (t.grossPnlPoints ?? null);
                const net = open ? fNet : (t.netPnlTwd ?? null);
                return (
                  <tr key={t.id} className="border-t border-[var(--border)] align-top">
                    <td className="px-2 py-1.5 whitespace-nowrap text-[var(--dim)]">{i + 1}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">{fmtTime(t.entryTime)}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      {open ? <span className="text-[var(--accent)]">未平倉</span> : fmtTime(t.exitTime ?? "")}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap text-[var(--dim)]">
                      {open ? "—" : fmtDuration(t.entryTime, t.exitTime ?? "")}
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap">
                      <span className={`rounded px-1.5 py-0.5 text-xs font-semibold ${t.side === "long" ? "bg-[#e8452c]/15 text-[#e8452c]" : "bg-[#1faa6b]/15 text-[#1faa6b]"}`}>
                        {t.side === "long" ? "多" : "空"}
                      </span>
                    </td>
                    <td className="px-2 py-1.5 whitespace-nowrap text-[var(--dim)]">{t.contract}</td>
                    <td className="px-2 py-1.5 text-right whitespace-nowrap">{t.qty}</td>
                    <td className="px-2 py-1.5 text-right whitespace-nowrap">{fmtPrice(t.entryPrice)}</td>
                    <td className="px-2 py-1.5 text-right whitespace-nowrap">{open ? "—" : fmtPrice(t.exitPrice ?? 0)}</td>
                    <td className={`px-2 py-1.5 text-right whitespace-nowrap ${pts != null ? pnlColor(pts) : "text-[var(--dim)]"}`}>
                      {pts != null ? `${fmtSigned(Math.round(pts * 100) / 100)} 點` : "—"}
                    </td>
                    <td className={`px-2 py-1.5 text-right whitespace-nowrap ${net != null ? pnlColor(net) : "text-[var(--dim)]"}`}>
                      {net != null ? fmtTwd(net) : "—"}
                      {open && net != null && <span className="text-[var(--dim)]">（浮動）</span>}
                    </td>
                    <td className="min-w-36 px-2 py-1.5 text-xs text-[var(--dim)]">{open ? (t.note || "—") : exitReason(t.note)}</td>
                    <td className="px-2 py-1.5 whitespace-nowrap text-xs text-[var(--dim)]">{SOURCE_LABEL[t.source]}</td>
                    <td className="px-2 py-1 whitespace-nowrap">
                      {confirmDeleteId === t.id ? (
                        <span className="flex gap-1">
                          <button type="button" disabled={deleteMut.isPending} onClick={() => deleteMut.mutate(t.id)}
                            className="min-h-8 rounded bg-[#e8452c] px-2 text-xs font-semibold text-white disabled:opacity-60">
                            確認刪除？
                          </button>
                          <button type="button" onClick={() => setConfirmDeleteId(null)}
                            className="min-h-8 rounded border border-[var(--border)] px-2 text-xs text-[var(--dim)]">
                            取消
                          </button>
                        </span>
                      ) : (
                        <button type="button" onClick={() => setConfirmDeleteId(t.id)} aria-label={`刪除交易 #${t.id}`}
                          className="min-h-8 rounded border border-[var(--border)] px-2 text-xs text-[var(--dim)] hover:text-[#e8452c]">
                          刪除
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
