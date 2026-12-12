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
- **Refresh policy**: on-demand lazy loading with a three-layer cache (changed 2026-12-13 per user request 改要用的時候讀取；daily Drive sync cron `taifex-drive-sync` removed, `syncFromDrive`/`getSyncStatus` actions and the sync panel retired; `sync_runs` table kept as history). Selecting an uncached date runs `loadDay`:
  1. **DB cache** (`trading_days`/`day_ticks` + `day_cache_meta` origin) — served immediately.
  2. **GitHub cache**: repo `b10036337/taifex-tx-chart` (user made it PUBLIC 2026-12-13, private=false verified by parent), `data/tx/YYYY-MM-DD.json` + `data/index.json` (pushed by the parent agent 2026-12-13; 21 days matching the seed, plus missing record for 2026-11-23). Format verified by the builder via the GitHub connector: `{symbol,date,contract,start_price,tick_count,encoding,data}`; `data` = base64 of a varint stream per tick (unsigned LEB128 dt, zigzag-varint dp, varint vol; first dt from previous calendar day 15:00, first dp from start_price). Independent Python decode of 2026-11-18 reproduced exactly 66,452 ticks, prices 40050→40025, total vol 82,587. Because the repo is public, `loadDay` fetches `https://raw.githubusercontent.com/b10036337/taifex-tx-chart/main/data/tx/<date>.json` directly server-side with no authorization; a 404 genuinely means the day is absent and the client proceeds to Drive immediately. Only a non-404 direct-fetch failure falls back to spawning the user's agent via `ctx.agent.spawnTask` (expectsAction `importGithubDay`, dedupeKey per date) to fetch through the GitHub connector; `reportGithubMiss` records a confirmed absence. Poll timeout 150s, with a user-facing skip-to-Drive button. Public means readable by anyone, NOT writable: write-back still requires the user's GitHub authorization (see below).
  3. **Google Drive**: `loadDayFromDrive` lists the public TaifexRPT folder (root ID 1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE; year subfolder resolved by name at runtime), downloads Daily_YYYY_MM_DD.zip, parses TX near-month exactly like the seed pipeline, caches the day with `pending_push=1`.
  - **Failures cached**: non-trading days (Taifex 404 fake files), corrupt uploads (e.g. truncated 2026-11-23), and not-yet-uploaded dates are recorded in `load_failures` (stage, reason, attempted_at) and returned without re-downloading until the user presses 重試.
  - **Write-back**: Drive-loaded days are listed as 待寫回 GitHub in the cache panel. The artifact cannot push to the private repo itself (connector write needs the user's approval outside the artifact), so `exportPendingDay` produces the exact `data/tx/<date>.json` (varint base64 via privileged encoder) and updated `data/index.json` for download; the user asks Muse to push, then confirms with `markPushed`. Nothing is ever silently marked as pushed.
  - **Verified at build time (2026-12-13, earlier sync build)**: embeddedfolderview listing works server-side for root (16 year folders + 1 PDF; 2026 folder ID 1Ux10iyPCYA79Lb5iYKySLLNdmG-2p5Sk) and for the 2026 folder (345 entries, latest Daily_2026_12_11.zip). Download via `https://drive.usercontent.google.com/download?id=<id>&export=download&confirm=t` returned the raw zip with no interstitial. The zip+Big5 parse reproduced 2026-12-11 exactly (contract 202612, 111,834 ticks, vol 139,087, start 39017) and rejected 2026-11-23 (654,779 bytes, EOCD missing = truncated).
- **Growth**: grows by one trading day per sync; ~14 MB of delta arrays for the initial 21 days.
- **Ordering**: days ascending by date; ticks ascending by sec within a day.
- **Time semantics**: tick sec is an offset from previous calendar day 15:00 Asia/Taipei; candle labels are bucket start times; trading day = prev-day 15:00 night session + same-day 08:45~13:45 day session.

## Indicator alignment (2026-12-13)
- FVG + Order Block aligned to the TradingView script "FVG + Order Block Toolkit [ForexCracked]" (https://tw.tradingview.com/script/y56P9L6q-FVG-Order-Block-Toolkit-ForexCracked/) per the user's request: displacement Order Blocks (body > displacement × ATR14, last opposite candle within lookback as the zone), FVG minimum size in points or ATR multiple, mitigation by close-cross (Toolkit, OB default) or touch/cross (FVG default), shared Max zone age (default 200), corner dashboard of unmitigated Bull/Bear FVG/OB counts, and in-page toast alerts on newly confirmed zones in replay mode. All computed client-side from the same tick-derived candles; no new external data source. Existing order-flow (tick-rule Delta/CVD/Footprint/big orders) unchanged.

## Rejected approaches
- **Tried**: client-side static import of the 14 MB JSON / runtime fetch from Google Drive
  **Why rejected**: spec requires server-side/DB storage with per-day loading; Drive fetch at runtime is fragile and unauthenticated. Instead the gzip+base64 payload (~3 MB) is embedded in the server bundle and imported into the DB once by seedData.
- **Tried**: server-side pre-aggregated candles only
  **Why rejected**: tick replay needs raw ticks anyway; per-day tick payload (~700 KB) aggregates in the client in milliseconds, so one payload serves all timeframes and replay.
