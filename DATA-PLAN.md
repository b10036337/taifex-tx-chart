# Data Plan

## Context provenance
- `先做最近一個月的台指期近月` (prior user statement; scope = 2026-11-12 ~ 2026-12-11 台指期近月 TX)
- `已完成資料調查與前處理，請直接使用，不要用示範/假資料` (parent handoff; processed data at ~/workspace/taifex/out/, verified facts below)
- `21 個交易日合計 2,208,918 筆 TX 近月 tick；compact JSON 14,221,909 bytes，gzip 約 2.26 MB` (parent handoff verification numbers; re-verified by probe below)

## Tested sources
### ~/workspace/taifex/out/tx_near_month_compact.json (delta-encoded TX near-month ticks)
**Used by**: seedData (post-submit import into DB), getDataset, getDayTicks
**Test command**: `python3 -c json.load + per-day len(dt/dp/vol) + totals`
**Sample output**: top keys [symbol, name, source, missing, days]; 21 days 2026-11-12~2026-12-11; contracts 202611 (11/12~11/18) then 202612 (11/19~); 2026-12-11: start_price 39017, len(dt)=len(dp)=len(vol)=111,834, sum(vol)=139,087; total ticks across 21 days = 2,208,918 (matches handoff exactly)
**Processing**: dt = delta seconds from previous tick (sec base = previous calendar day 15:00; 0=15:00, 50400=05:00, 63900=08:45, 81900=13:45); dp = delta price from start_price; vol = contracts already = source (B+S)/2. Seed action decodes deltas server-side, computes per-day OHLC/tick count/total vol, stores raw delta arrays per day in DB; client fetches one day at a time and aggregates candles client-side.
### Missing day record (inside the same JSON)
**Sample output**: missing = [{date: 2026-11-23, reason: 來源 zip 截斷損壞（表頭宣告壓縮大小 4,759,640 bytes，實際檔案僅 654,779 bytes），無法解出 TX 資料}]
**Processing**: surfaced verbatim in the UI day selector (disabled, marked 缺失) and data-notes section; never backfilled.

## Long-term data behavior
- **Refresh policy**: none — fixed historical dataset 2026-11-12~2026-12-11 imported once via post-submit seedData action (idempotent; skips if already seeded). No schedule.
- **Growth**: static; 21 day rows, ~14 MB of delta arrays in DB total.
- **Ordering**: days ascending by date; ticks ascending by sec within a day.
- **Time semantics**: tick sec is an offset from previous calendar day 15:00 Asia/Taipei; candle labels are bucket start times; trading day = prev-day 15:00 night session + same-day 08:45~13:45 day session.

## Rejected approaches
- **Tried**: client-side static import of the 14 MB JSON / runtime fetch from Google Drive
  **Why rejected**: spec requires server-side/DB storage with per-day loading; Drive fetch at runtime is fragile and unauthenticated. Instead the gzip+base64 payload (~3 MB) is embedded in the server bundle and imported into the DB once by seedData.
- **Tried**: server-side pre-aggregated candles only
  **Why rejected**: tick replay needs raw ticks anyway; per-day tick payload (~700 KB) aggregates in the client in milliseconds, so one payload serves all timeframes and replay.
