# 台指期 K 棒看盤介面（TX 近月 TICK 回放）

台指期（TX）近月合約的專業 K 棒看盤與 TICK 回放介面。以真實逐筆成交資料回放盤勢：選定交易日後從第一筆 tick 開始播放，當前 K 棒隨每一筆成交即時變動，歷史 K 棒完整顯示、當日未來走勢不偷看（anti-lookahead）。

> 這是 Muse web artifact（TypeScript space，slug：`tai-zhi-qi-k-bang-kan-pan-jie-mian`）的原始碼備份快照。介面本身不含 tick 資料本體，資料匯入方式見下方「資料來源與重新匯入」。

## 功能清單

- **時間刻度切換**：日K／60K／5K／1K
  - 60K 依盤別對齊：夜盤 15:00、16:00、…、04:00；日盤 08:45、09:45、10:45、11:45、12:45
  - 1K／5K 依時鐘對齊（夜盤自 15:00、日盤自 08:45 起算）
  - K 棒時間標籤為該棒的起始時間
- **盤別切換**：全盤（夜盤＋日盤）／僅日盤，圖上有夜盤／日盤分隔標示
- **TICK 回放**：播放／暫停、速度 x10／x60／x300／x1000、逐筆前進、跳下一分鐘、跳夜盤開盤／日盤開盤／收盤、進度滑桿拖曳；長時間無成交區間（含 05:00→08:45 盤間休息）自動壓縮，不會空等
- **圖表**：成交量副圖、MA5／MA10／MA20 均線開關、十字游標 OHLC 資訊列、最新價虛線、滾輪縮放與拖曳平移、日K 合約換月分隔標示
- **最近成交明細**：回放游標當下最近 22 筆成交（時間／價格／量，台股紅漲綠跌）
- **技術指標**（皆可個別開關、參數可調並保存於裝置 localStorage；回放時只用游標以前的資料，含前一交易日 K 棒暖機）：
  - **KD** 隨機指標（副圖，含 20／80 參考線）
  - **MACD**（副圖，DIF／訊號線／柱狀圖）
  - **RSI**（副圖，含 30／50／70 參考線）
  - **布林通道 Bollinger Bands**（主圖疊加）
  - **CDP** 逆勢操作系統五檔水平線（主圖疊加）：AH／NH／CDP／NL／AL
  - **VuManChu Swing**（主圖疊加）：濾波線（上升亮綠、下降粉紅）、上下帶、交替 Buy／Sell 標籤；形成中 K 棒的標籤以空心半透明表示「未確認」

### 指標參數預設值

| 指標 | 預設參數 |
| --- | --- |
| KD | RSV 期 9、K 平滑 3、D 平滑 3 |
| MACD | 快 12、慢 26、訊號 9 |
| RSI | 期數 14 |
| 布林通道 | 期數 20、倍數 2 |
| CDP | 無參數，由前一交易日高／低／收計算：CDP = (H + L + 2C) / 4，AH = CDP + (H − L)、NH = 2·CDP − L、NL = 2·CDP − H、AL = CDP − (H − L)。日K 刻度以日K 本身的前一日高低收計算；資料第一日（2026-11-12）無前日資料，不畫 CDP |
| VuManChu Swing | Swing Period 20、Multiplier 3.5、Source = Close |

**VuManChu 來源註明**：[VuManChu Swing Free](https://www.tradingview.com/script/q23anHmP-VuManChu-Swing-Free/)（TradingView）。該腳本本質為 DonovanWall 的舊版 **Range Filter**（MPL 開源），VuManChu 以「VuManChu Swing」之名發布；本專案依原邏輯自行實作（`client/src/lib/market.ts` 的 `vuManChuSwing`），未複製其程式碼。

## 資料來源與範圍

- 來源：**TaifexRPT**（Google Drive 資料夾），即臺灣期貨交易所每日 TICK 檔案 `Daily_YYYY_MM_DD.zip`（zip 內為 Big5 編碼 `.rpt`，欄位：成交日期、商品代號、到期月份、成交時間、成交價格、成交數量）
- 範圍：**2026-11-12 ~ 2026-12-11**，共 **21 個交易日**、**2,208,918 筆** TX 近月 tick
- **近月判定**：每日取商品代號 TX、到期月份不含「/」的單月合約（排除價差組合），以當日成交量最大者為近月。2026-11-18 以前為 202611 合約，2026-11-19 起換月為 202612
- **成交量**：原始檔案成交數量為買賣合計（B+S），圖中量為除以 2 後的口數
- **交易日定義**：前一曆日 15:00 夜盤開盤 → 當日 05:00 夜盤收盤；08:45 ~ 13:45 為日盤。05:00 與 13:45 的收盤 tick 併入該盤最後一根分鐘 K
- **缺失日**：2026-11-23 來源 zip 本身截斷損壞（表頭宣告壓縮大小 4,759,640 bytes，實際檔案僅 654,779 bytes），無法解出 TX 資料；介面明確標示缺失，不產生 K 棒、亦不補值

## 資料檔位置與格式（未包含在本備份）

tick 資料本體（約 14 MB）**不放進本 repo**，避免超過 GitHub 單檔／push 上限：

- 位置：`~/workspace/taifex/out/tx_near_month_compact.json`（未壓縮中間檔 `tx_near_month.json` 約 35 MB）
- 格式：JSON，頂層 `{ symbol, name, source, missing[], days[] }`；每個交易日為 `{ date, contract, start_price, dt[], dp[], vol[] }`，採 **delta 編碼**：
  - `dt`：距上一筆 tick 的秒數。時間基準為前一曆日 15:00（sec 0 = 15:00、50400 = 05:00、63900 = 08:45、81900 = 13:45）
  - `dp`：距上一筆 tick 的價格差，第一筆由 `start_price` 起算
  - `vol`：該筆成交口數（已為 (B+S)/2）
- 資料處理程式：`tools/process.py`（已隨本備份保存）。用法：對下載好的 `Daily_YYYY_MM_DD.zip` 執行，擷取 TX 近月、判定換月、換算交易日秒數偏移，輸出上述 compact JSON

## 資料如何重新匯入（seedData）

1. 將 compact JSON **gzip 後再 base64 編碼**（約 3.1 MB），寫入 `server/src/seed-data.ts`，匯出常數 `SEED_PAYLOAD_B64: string`。本備份中的 `seed-data.ts` 是不含資料的 placeholder，還原時以實際 payload 覆蓋
2. 平台端 `server/src/privileged.ts` 的 privileged handler `unpackSeedPayload` 用 `node:zlib` 解壓該 payload（action 沙箱無法直接用 host 模組，故走 privileged contract）
3. Server action **`seedData`**（`server/src/actions.ts`）解開 JSON 後逐日寫入 DB：每日摘要（合約、OHLC、tick 數、總量）寫入 `trading_days`、原始 delta 陣列寫入 `day_ticks`、資料來源與缺失日清單寫入 `dataset_meta`（schema 見 `server/src/schema.ts`，migration 見 `drizzle/`）
4. `seedData` 為冪等：DB 已有資料時直接回報既有筆數，不重複匯入。首次部署時由平台在送出後自動呼叫一次
5. 前端透過 `getDataset` 取得每日摘要、透過 `getDayTicks` 逐日載入 tick payload，在瀏覽器端解碼並聚合 K 棒（`client/src/lib/market.ts`）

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
  src/App.tsx      主畫面：報價列、工具列、回放控制、成交明細、資料說明
  src/components/Chart.tsx   Canvas K 線圖（主圖／量圖／KD／MACD／RSI 副圖、指標疊加）
  src/lib/market.ts          tick 解碼、K 棒聚合、指標計算（KD/MACD/RSI/布林/CDP/VuManChu）
  src/api.ts       typed actions client
server/
  src/actions.ts   seedData / getDataset / getDayTicks
  src/schema.ts    Drizzle schema（trading_days / day_ticks / dataset_meta）
  src/privileged.ts  解壓 seed payload 的 privileged handler
  src/seed-data.ts   seed payload（備份中為 placeholder，見上）
drizzle/           SQL migrations
tools/process.py   Taifex 原始檔 → compact JSON 的資料處理程式
DATA-PLAN.md       資料來源、驗證紀錄與設計決策
```

## 備份排除項目

以下刻意不納入本備份：`app.db`（平台資料庫，含已匯入的 tick 資料）、`node_modules`、建置產物（`client/dist*`、`server/dist`、`.space-build*`、`audits/`、`.harness/`、`*.tsbuildinfo`）、tick 資料本體（compact JSON 14 MB 與內嵌 payload 的原始 `seed-data.ts`）、icon 等平台產生的檔案，以及任何密鑰／token／`.env`（本專案原本就沒有）。
