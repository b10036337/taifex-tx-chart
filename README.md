# 台指期 K 棒看盤介面（TX 近月 TICK 看盤／回放）

台指期（TX）近月合約的專業 K 棒看盤介面，具備**看盤模式**與 **TICK 重播模式**雙模式，並內建 **VuManChu Swing 訊號回測**：開啟介面即直接顯示已跑好的回測報告與逐筆交易流水帳，不需現場執行。資料採**按需讀取＋三層快取**：選到哪一天才載入哪一天，讀過的日期存入本地快取，下次直接使用。

> 這是 Muse web artifact（TypeScript space，slug：`tai-zhi-qi-k-bang-kan-pan-jie-mian`）的原始碼備份。本 repo 已改為 **public**。TICK 資料快取以 `data/tx/` 形式存放在本 repo（格式見下方「GitHub 資料快取格式」）；介面執行時的資料庫（`app.db`）不納入備份。

## 雙模式

- **看盤模式（預設）**：開啟即顯示所選交易日的完整 K 棒與指標（全日開高低收），不自動重播，可自由縮放、平移、切換刻度看盤。
- **重播模式**：從所選交易日第一筆 tick 開始回放，當前 K 棒隨每一筆成交即時變動，歷史 K 棒完整顯示、當日未來走勢不偷看（anti-lookahead）；播放／暫停、速度 x10／x60／x300／x1000、逐筆前進、跳下一分鐘、跳夜盤開盤／日盤開盤／收盤、進度滑桿拖曳；長時間無成交區間（含 05:00→08:45 盤間休息）自動壓縮，不會空等。
- 兩種模式來回切換**不重置**日期、時間刻度、盤別與指標設定，也不重新載入資料。

## Swing 訊號回測與交易流水帳

交易進出**完全由 VuManChu Swing 訊號以 TICK 層級執行**，沒有手動交易介面（手動輸入表單、快速記錄、圖上平倉按鈕皆已移除）。

- **開啟即顯示**：預設回測在**伺服器端**執行（`ensureDefaultBacktest` action，引擎為 `server/src/backtest.ts`，與前端 `client/src/lib/backtest.ts` 同邏輯）。流水帳中尚無回測紀錄時，開啟介面會自動以預設參數（5K／全盤／Swing Period 20 × Multiplier 3.5／1 口／滑價 1 點／每日收盤平倉／無停損停利）跑完並寫入，報告直接展開顯示；已有紀錄時不重跑，報告由已存交易列重建。自動執行失敗會顯示狀態與「重新嘗試」按鈕，不靜默失敗。
- **執行規則（無未來函數）**：訊號於 K 棒收盤確認 → 下一根 K 的第一筆 tick 成交（±不利滑價）；反向訊號同價平倉兼反手（always-in）；停損／停利逐 tick 檢查；每日最後一筆 tick 強制平倉（可關）；回測範圍結束時以最後一筆 tick 平倉。
- **回測報告**（`client/src/components/BacktestPanel.tsx`，報告專用、無參數設定區塊）：總淨損益、筆數、勝率、平均獲利／虧損、獲利因子、最大回撤（金額與 %）、最大連續虧損、平均持倉時間、多空分拆、每日損益、權益曲線、參數快照，以及範圍內的換月（2026-11-19 202611→202612）與缺失日（2026-11-23）註記。
- **交易紀錄流水帳**（`client/src/components/TradeJournal.tsx`）：以**表格**逐筆顯示每一筆交易——進場時間／出場時間（完整 `YYYY-MM-DD HH:MM:SS`，非整天合計）、持倉時長、方向、合約、口數、進場價、出場價、損益點數、淨損益（紅正綠負）、出場原因／備註、來源；表頭固定、手機可橫向捲動。提供篩選與 CSV 匯出（含僅匯出回測紀錄）與刪除（清理用）。彙總統計只放在回測報告，流水帳不重複顯示統計區塊。
- **損益計算僅由伺服器端**（`computeTradePnl`）：毛損益點數 = 方向 ×（出場 − 進場）× 口數；毛損益金額 = 點數 × 每點價值（TX 預設 NT$200）；手續費 = 每邊費用 × 口數 × 2（預設 50 元）；期交稅 =（進場價 + 出場價）× 每點價值 × 口數 × 稅率（預設 0.002%）；淨損益 = 毛損益 − 手續費 − 稅。重新執行回測會先清除全部舊回測列再寫入新結果，不累積殘留。

## 資料讀取：按需三層快取

在**日期選擇器**選任意日期（2011 年至今）時，依序讀取：

1. **本地快取（介面 DB）**：讀過的日期直接使用，最快。
2. **GitHub 資料快取**：本 repo `data/tx/<日期>.json`。repo 為 public，server 端直接以公開 raw 網址讀取，不需授權；回傳 404 代表該日不在快取，立即進下一層。只有非 404 的讀取失敗才 fallback：透過 `ctx.agent.spawnTask` 請使用者的 agent 以 GitHub 連接器讀檔，經 `importGithubDay` 存入快取（或以 `reportGithubMiss` 回報確認無此檔）。
3. **Google Drive**：公開資料夾 **TaifexRPT**（root ID `1mLvxQdqEQUty9EOeUQ33BoQcqxToM-SE`，年份子資料夾於執行時依名稱解析，跨年自動接軌）下載該日 `Daily_YYYY_MM_DD.zip`，解析 TX 近月 tick 後存入快取。

- **失敗會被記住**：非交易日（期交所 404 假檔）、來源損壞（如 2026-11-23 截斷 zip）、尚未上傳的日期，失敗原因記錄於 `load_failures`，再次選到同一日期直接顯示原因、不重複下載，按「重試」才重新嘗試。
- **待寫回 GitHub**：從 Drive 新抓到的日期會標記 `pending_push`，列在快取面板的「待寫回 GitHub」清單。public 只代表任何人可**讀**，寫入仍需 GitHub 授權，程式不會靜默 push：`exportPendingDay` 產生該日的 `data/tx/<日期>.json` 與更新後的 `data/index.json` 內容供下載／交由 Muse 經使用者批准後 push，push 完成再以 `markPushed` 清除標記。

## 功能清單

- **時間刻度切換**：日K／60K／5K／1K
  - 60K 依盤別對齊：夜盤 15:00、16:00、…、04:00；日盤 08:45、09:45、10:45、11:45、12:45
  - 1K／5K 依時鐘對齊（夜盤自 15:00、日盤自 08:45 起算）
  - K 棒時間標籤為該棒的起始時間
- **盤別切換**：全盤（夜盤＋日盤）／僅日盤，圖上有夜盤／日盤分隔標示
- **圖表**：成交量副圖、MA5／MA10／MA20 均線開關、十字游標 OHLC 資訊列、最新價虛線、滾輪縮放與拖曳平移、日K 合約換月分隔標示
- **最近成交明細**：游標當下最近 22 筆成交（時間／價格／量，台股紅漲綠跌）
- **交易標記**：流水帳交易的進／出場點標示於圖上（重播模式預設只顯示游標以前的標記，可開「顯示全部標記」）
- **快取面板**：已快取天數、待寫回 GitHub 清單、載入失敗紀錄

## 技術指標

皆可個別開關、參數可調並保存於裝置 localStorage；重播時只用游標以前的資料，含前一交易日 K 棒暖機。

- **KD** 隨機指標（副圖，含 20／80 參考線）
- **MACD**（副圖，DIF／訊號線／柱狀圖）
- **RSI**（副圖，含 30／50／70 參考線）
- **布林通道 Bollinger Bands**（主圖疊加）
- **CDP** 逆勢操作系統五檔水平線（主圖疊加）：AH／NH／CDP／NL／AL
- **VuManChu Swing**（主圖疊加）：濾波線（上升亮綠、下降粉紅）、上下帶、交替 Buy／Sell 標籤；形成中 K 棒的標籤以空心半透明表示「未確認」
- **FVG（Fair Value Gap）**：三根 K 定義（多頭＝第 3 根低點高於第 1 根高點，藍色；空頭相反，橘色，避免與台股紅漲綠跌混淆）。區間自形成處向右延伸：價格觸及為部分回補（變淡、虛線邊框），穿越遠端邊緣為完全回補（預設不顯示，可開「顯示已回補」）。最小缺口過濾可切換**點數／ATR 倍數**兩種模式；回放時未收 K 的 FVG 為暫定（虛線半透明）
- **Order Block（訂單塊）**：displacement 型。一根 K 的實體 |收−開| 大於 Displacement × ATR 時觸發，往回 Lookback 內找移動前最後一根反向 K，以其高／低點為 OB 區間。畫法與 FVG 區隔：OB 為粗邊框＋淡填充方塊（標籤 Bull OB／Bear OB），FVG 為柔和填充。OB 回補判定預設「收盤穿越」，FVG 預設「觸及／穿越」，皆可切換；FVG 與 OB 共用 Max zone age
- **儀表板**：主圖角落（位置可選四角、預設右上，可收合）即時顯示未回補的 Bull FVG／Bear FVG／Bull OB／Bear OB 數量與總數，只計已確認（已收 K）區間，隨刻度／日期／重播游標更新
- **警報**（預設關）：僅重播模式下，新 FVG 或新 OB 確認形成時以畫面內 toast 提示（時間、類型、區間價格），不要求瀏覽器通知權限
- **訂單流（tick rule 估算）**：
  - **Delta 副圖＋CVD 累計線**：每根 K 的估算主動買量 − 主動賣量；CVD 連續累計，含前一交易日暖機
  - **Footprint 價格階梯**：游標所指（或最新）K 棒的量價分布，每階左為估算賣量、右為估算買量，標示 POC（最大量價格階），單階買／賣量達另一方設定倍數視為失衡並高亮
  - **大單標記**：單筆成交量 ≥ 門檻（預設 50 口）的 tick 在主圖成交價位置打點（估算買方紅、賣方綠，點大小隨量）

> **FVG／Order Block 對齊來源**：TradingView 腳本 [FVG + Order Block Toolkit [ForexCracked]](https://tw.tradingview.com/script/y56P9L6q-FVG-Order-Block-Toolkit-ForexCracked/) 的語意（displacement OB、ATR 過濾、收盤穿越回補、Max zone age、儀表板計數），本專案依其邏輯自行實作（`client/src/lib/market.ts` 的 `detectFvg`／`detectOrderBlocks`），未複製其程式碼。

> **訂單流估算註明**：來源 TICK 只有成交時間／價格／量，**沒有買賣報價（bid/ask）與委託簿**，無法得知真實主動買賣方。訂單流採業界常用 **tick rule 估算**：成交價高於前一筆＝主動買、低於＝主動賣、相同＝沿用前一筆方向、當日第一筆為中性（量各半）。Delta／CVD／Footprint／大單方向皆為估算值，方向判斷大致可靠，但不等於真實委託簿數據。

### 指標參數預設值

| 指標 | 預設參數 |
| --- | --- |
| KD | RSV 期 9、K 平滑 3、D 平滑 3 |
| MACD | 快 12、慢 26、訊號 9 |
| RSI | 期數 14 |
| 布林通道 | 期數 20、倍數 2 |
| CDP | 無參數，由前一交易日高／低／收計算：CDP = (H + L + 2C) / 4，AH = CDP + (H − L)、NH = 2·CDP − L、NL = 2·CDP − H、AL = CDP − (H − L)。日K 刻度以日K 本身的前一日高低收計算；資料第一日（2026-11-12）無前日資料，不畫 CDP |
| VuManChu Swing | Swing Period 20、Multiplier 3.5、Source = Close |
| FVG | 最小缺口 5 點（點數模式）／0.1 × ATR14（ATR 模式）、顯示最近 20 個、回補判定＝觸及／穿越、Max zone age 200 根（與 OB 共用，0＝不限） |
| Order Block | Displacement 1.0 × ATR14、Lookback 10 根、回補判定＝收盤穿越 |
| 儀表板 | 位置右上 |
| Footprint | 價格分組 5 點一階、失衡倍數 3 倍 |
| 大單標記 | 門檻 50 口 |
| Swing 回測（預設） | 5K／全盤／1 口／滑價 1 點／每日平倉開／停損停利關／每點 NT$200／手續費每邊 50／稅率 0.002% |

**VuManChu 來源註明**：[VuManChu Swing Free](https://www.tradingview.com/script/q23anHmP-VuManChu-Swing-Free/)（TradingView）。該腳本本質為 DonovanWall 的舊版 **Range Filter**（MPL 開源），VuManChu 以「VuManChu Swing」之名發布；本專案依原邏輯自行實作（`client/src/lib/market.ts` 的 `vuManChuSwing`），未複製其程式碼。

## 資料來源與範圍

- 來源：**TaifexRPT**（Google Drive 資料夾），即臺灣期貨交易所每日 TICK 檔案 `Daily_YYYY_MM_DD.zip`（zip 內為 Big5 編碼 `.rpt`，欄位：成交日期、商品代號、到期月份、成交時間、成交價格、成交數量）
- 初始資料集（seed）：**2026-11-12 ~ 2026-12-11**，共 **21 個交易日**、**2,208,918 筆** TX 近月 tick；其後日期皆由按需讀取流程（GitHub 快取／Drive）逐日補入
- **近月判定**：每日取商品代號 TX、到期月份不含「/」的單月合約（排除價差組合），以當日成交量最大者為近月。2026-11-18 以前為 202611 合約，2026-11-19 起換月為 202612
- **成交量**：原始檔案成交數量為買賣合計（B+S），圖中量為除以 2 後的口數
- **交易日定義**：前一曆日 15:00 夜盤開盤 → 當日 05:00 夜盤收盤；08:45 ~ 13:45 為日盤。05:00 與 13:45 的收盤 tick 併入該盤最後一根分鐘 K
- **缺失日**：2026-11-23 來源 zip 本身截斷損壞（表頭宣告壓縮大小 4,759,640 bytes，實際檔案僅 654,779 bytes），無法解出 TX 資料；介面明確標示缺失，不產生 K 棒、亦不補值

## GitHub 資料快取格式（`data/tx/`）

- 每個交易日一個檔案：`data/tx/YYYY-MM-DD.json`，內容為 `{ symbol, date, contract, start_price, tick_count, encoding, data }`
- `data` 為 **varint + base64** 編碼的字串：將每筆 tick 依序編成位元組流後 base64。每筆 tick 三個欄位：
  - `dt`：unsigned LEB128 varint，距上一筆 tick 的秒數（第一筆為距前一曆日 15:00 的秒數；sec 0 = 15:00、50400 = 05:00、63900 = 08:45、81900 = 13:45）
  - `dp`：zigzag-varint，距上一筆 tick 的價格差（第一筆由 `start_price` 起算）
  - `vol`：varint，該筆成交口數（已為 (B+S)/2）
- `data/index.json` 為索引：`{ symbol, name, format, days: [{ date, contract, tick_count, path }], missing: [{ date, reason }] }`，列出全部已快取日期與缺失日紀錄

## 介面 DB 內的 tick 格式

DB 快取（`day_ticks.payload`）與前端傳輸採 delta 編碼 JSON：`{ dt[], dp[], vol[] }`，語意與上節相同（dt 秒差、dp 價差、vol 口數）。資料處理程式：`tools/process.py`（隨本備份保存），對下載好的 `Daily_YYYY_MM_DD.zip` 執行，擷取 TX 近月、判定換月、換算交易日秒數偏移，輸出 compact JSON（本機中間檔 `~/workspace/taifex/out/tx_near_month_compact.json`，不納入 repo）。

## 資料如何匯入

### 初始資料集（seedData，一次性）

1. 將 compact JSON **gzip 後再 base64 編碼**（約 3.1 MB），寫入 `server/src/seed-data.ts`，匯出常數 `SEED_PAYLOAD_B64: string`。本備份中的 `seed-data.ts` 是不含資料的 placeholder，還原時以實際 payload 覆蓋
2. 平台端 `server/src/privileged.ts` 的 privileged handler `unpackSeedPayload` 用 `node:zlib` 解壓該 payload（action 沙箱無法直接用 host 模組，故走 privileged contract）
3. Server action **`seedData`** 解開 JSON 後逐日寫入 DB：每日摘要寫入 `trading_days`、原始 delta 陣列寫入 `day_ticks`、來源與缺失日清單寫入 `dataset_meta`、快取來源標記寫入 `day_cache_meta`（origin = `seed`）
4. `seedData` 為冪等：DB 已有資料時直接回報既有筆數，不重複匯入

### 按需載入（日常使用）

| Action | 用途 |
| --- | --- |
| `getDataset` | 已快取日期的摘要、來源標記、待寫回清單、失敗紀錄 |
| `getDayTicks` | 取一個已快取交易日的 tick payload 供前端聚合 K 棒 |
| `loadDay` | 按需載入：DB 快取 → GitHub 公開 raw 直讀（404＝無此日）→ 非 404 失敗時 spawn agent 經連接器讀檔 |
| `loadDayFromDrive` | 從 Drive 下載解析該日 zip，存入快取並標記待寫回 |
| `importGithubDay` / `reportGithubMiss` | agent 讀檔結果回存／回報 GitHub 無此日 |
| `getLoadState` | 查詢單一日期的載入狀態（供前端輪詢） |
| `getCacheStatus` | 快取總覽：已快取天數、待寫回清單、失敗紀錄 |
| `exportPendingDay` | 產生待寫回日期的 `data/tx/<日期>.json` 與更新後 `index.json` 內容 |
| `markPushed` | 使用者確認已 push 後清除待寫回標記 |
| `deleteCachedDay` | 刪除單日 DB 快取（維修／測試用，GitHub 與 Drive 副本不受影響） |
| `listTrades` | 流水帳交易列（依進場時間排序，含伺服器計算的損益欄位） |
| `saveBacktestTrades` | 清除全部舊回測列並寫入新回測結果（損益伺服器重算） |
| `ensureDefaultBacktest` | 無回測紀錄時在伺服器端跑預設回測並寫入；已有紀錄則直接回報（開啟即顯示的關鍵） |
| `deleteTrade` | 刪除單筆流水帳紀錄（清理用） |

## 執行方式

### Muse 平台（原始執行環境）

本專案是 Muse 的 TypeScript web artifact：在平台上以 space 形式部署，`space.json` 為其設定（runtime `typescript`、entry `client/dist/index.html`）。平台負責 build（client bundle + server actions）、DB（SQLite/Drizzle）與 actions RPC，前端透過 `client/src/api.ts` 的 typed client 呼叫 `server/src/actions.ts` 的 actions。

### 本機（僅供檢視／型別檢查）

需要 [Bun](https://bun.sh) 1.3+：

```bash
bun install
bun run typecheck   # client + server 型別檢查
bun run build       # 產生 client/dist 與 server/dist（完整執行仍需 Muse 平台 runtime）
```

## 目錄結構

```
client/            前端（React 19 + TanStack Query + Tailwind CSS v4）
  src/App.tsx      主畫面：模式切換、日期選擇器、報價列、工具列、回放控制、成交明細、Footprint、快取面板、資料說明、回測報告與流水帳區
  src/components/Chart.tsx   Canvas K 線圖（主圖／量圖／Delta／KD／MACD／RSI 副圖、指標疊加、FVG／OB 區間、儀表板、交易標記）
  src/components/BacktestPanel.tsx   Swing 回測報告（開啟自動載入／伺服器端預設回測、統計、每日損益、權益曲線）
  src/components/TradeJournal.tsx    交易紀錄流水帳（表格逐筆完整時間、篩選、CSV 匯出、刪除）
  src/lib/market.ts          tick 解碼、K 棒聚合、指標計算（KD/MACD/RSI/布林/CDP/VuManChu/ATR/FVG/OB/訂單流/Footprint）
  src/lib/backtest.ts        前端回測引擎（與 server/src/backtest.ts 同邏輯，供自訂參數重跑）
  src/api.ts       typed actions client
server/
  src/actions.ts   seedData / getDataset / getDayTicks / loadDay / loadDayFromDrive / importGithubDay / reportGithubMiss / getLoadState / getCacheStatus / exportPendingDay / markPushed / deleteCachedDay / listTrades / saveBacktestTrades / ensureDefaultBacktest / deleteTrade 等
  src/backtest.ts  伺服器端回測引擎（decode／聚合／VuManChu Swing／TICK 進出執行）
  src/schema.ts    Drizzle schema（trading_days / day_ticks / dataset_meta / day_cache_meta / load_failures / load_state / sync_runs / trades）
  src/privileged.ts  seed 解壓、GitHub／Drive 讀檔與編解碼的 privileged handlers
  src/seed-data.ts   seed payload（備份中為 placeholder，見上）
drizzle/           SQL migrations（0001~0005，0005 為 trades 流水帳表）
data/tx/           TICK 資料快取（varint+base64 JSON，每日一檔 + index.json）
tools/process.py   Taifex 原始檔 → compact JSON 的資料處理程式
DATA-PLAN.md       資料來源、驗證紀錄與設計決策
```

## 備份排除項目

以下刻意不納入本備份：`app.db`（平台資料庫，含已匯入的 tick 資料）、`node_modules`、建置產物（`client/dist*`、`server/dist`、`.space-build*`、`audits/`、`.harness/`、`*.tsbuildinfo`）、內嵌 payload 的原始 `seed-data.ts`（備份中以 placeholder 取代）、icon 等平台產生的檔案，以及任何密鑰／token／`.env`（本專案原本就沒有）。
