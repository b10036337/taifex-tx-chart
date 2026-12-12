// Privileged (host-capable) functions for this space.
//
// Action code runs in a portable sandbox and may not import Node/Bun host
// modules. Two kinds of host work live here behind typed contracts:
//  - unpackSeedPayload: gunzip the embedded seed payload (node:zlib).
//  - Drive sync: fetch the public TaifexRPT Google Drive folder listings
//    (embeddedfolderview HTML) and download + parse one day's
//    Daily_YYYY_MM_DD.zip (zip inflate via node:zlib, Big5 .rpt decode),
//    reproducing ~/workspace/taifex/process.py exactly: TX only, spread
//    expiries (containing "/") excluded, near month = single-month expiry
//    with the day's max volume, contracts = source qty (B+S) / 2, tick sec
//    counted from the previous calendar day 15:00. Output is the same
//    delta encoding as the seed data: dt (sec delta, base prev-day 15:00),
//    dp (price delta from startPrice = first tick price), vol.

import { gunzipSync, inflateRawSync } from "node:zlib";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";
import { SEED_PAYLOAD_B64 } from "./seed-data";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

export const SeedContracts = definePrivilegedContracts({
  unpackSeedPayload: {
    request: z.object({}),
    response: z.object({ json: z.string() }),
    timeoutMs: 120_000,
  },
  listDriveFolder: {
    request: z.object({ folderId: z.string().min(1) }),
    response: z.object({
      entries: z.array(
        z.object({ id: z.string(), name: z.string(), modified: z.string() }),
      ),
    }),
    timeoutMs: 60_000,
  },
  fetchDriveDay: {
    request: z.object({ fileId: z.string().min(1) }),
    response: z.object({
      // imported: parsed OK, payload holds the delta-encoded ticks.
      // fake: the stored file is not a zip at all (Taifex 404 HTML page).
      // failed: a real zip that cannot be used (truncated/corrupt/no TX).
      outcome: z.enum(["imported", "fake", "failed"]),
      reason: z.string(),
      contract: z.string().nullable(),
      startPrice: z.number().nullable(),
      payload: z.string().nullable(),
    }),
    timeoutMs: 240_000,
  },
  fetchGithubDay: {
    // Direct read of data/tx/<date>.json from the GitHub repo. The repo is
    // public, so the raw URL works without authorization; httpStatus 404
    // therefore genuinely means the day file is absent.
    request: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
    response: z.object({
      found: z.boolean(),
      content: z.string().nullable(),
      httpStatus: z.number(),
      note: z.string(),
    }),
    timeoutMs: 60_000,
  },
  decodeGithubDayFile: {
    // Decodes one data/tx/<date>.json file (JSON text, or base64 of it as
    // delivered by the $file action-argument channel) into the delta
    // payload shape the DB stores: { dt, dp, vol } JSON.
    request: z.object({ content: z.string().min(1) }),
    response: z.object({
      ok: z.boolean(),
      reason: z.string(),
      date: z.string().nullable(),
      contract: z.string().nullable(),
      startPrice: z.number().nullable(),
      tickCount: z.number().nullable(),
      payload: z.string().nullable(),
    }),
    timeoutMs: 60_000,
  },
  encodeGithubDayFile: {
    // Encodes a cached day back into the data/tx/<date>.json GitHub format
    // (varint stream, base64) for the write-back flow.
    request: z.object({
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      contract: z.string().min(1),
      startPrice: z.number(),
      payload: z.string().min(2),
    }),
    response: z.object({ fileName: z.string(), content: z.string() }),
    timeoutMs: 60_000,
  },
});

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function listDriveFolder(folderId: string) {
  const url = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}#list`;
  const res = await fetch(url, { headers: { "User-Agent": UA } });
  if (!res.ok) throw new Error(`Drive 資料夾清單讀取失敗：HTTP ${res.status}`);
  const html = await res.text();
  const entries: { id: string; name: string; modified: string }[] = [];
  // Each entry block starts with: flip-entry" id="entry-<fileId>"
  const parts = html.split('flip-entry" id="entry-');
  for (const part of parts.slice(1)) {
    const end = part.indexOf('"');
    if (end < 0) continue;
    const id = part.slice(0, end);
    const title = /flip-entry-title">([^<]+)</.exec(part);
    if (!title?.[1]) continue;
    const mod = /flip-entry-last-modified"><div>([^<]*)</.exec(part);
    entries.push({ id, name: decodeEntities(title[1]), modified: mod?.[1] ?? "" });
  }
  if (entries.length === 0) {
    throw new Error("Drive 資料夾清單解析不到任何檔案（頁面格式可能已變更）");
  }
  return { entries };
}

// Extract one entry (by name suffix) from a zip buffer via the central
// directory. Throws on truncated/corrupt archives (e.g. the 2026-11-23
// upload whose EOCD record never made it to Drive).
function extractZipEntry(buf: Buffer, wantSuffix: string): Buffer {
  let eocd = -1;
  const scanFloor = Math.max(0, buf.length - 22 - 65_536);
  for (let i = buf.length - 22; i >= scanFloor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("zip 中央目錄缺失（檔案截斷損壞）");
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error("zip 中央目錄損壞");
    }
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString("utf8", off + 46, off + 46 + nameLen);
    if (name.toLowerCase().endsWith(wantSuffix)) {
      if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
        throw new Error("zip 本地檔頭損壞");
      }
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      if (dataStart + compSize > buf.length) {
        throw new Error("zip 檔案資料截斷（宣告大小超過實際檔案）");
      }
      const comp = buf.subarray(dataStart, dataStart + compSize);
      if (method === 8) return inflateRawSync(comp);
      if (method === 0) return Buffer.from(comp);
      throw new Error(`不支援的 zip 壓縮方式：${method}`);
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(`zip 內找不到 ${wantSuffix} 檔案`);
}

type FetchDayResult = {
  outcome: "imported" | "fake" | "failed";
  reason: string;
  contract: string | null;
  startPrice: number | null;
  payload: string | null;
};

const fail = (outcome: "fake" | "failed", reason: string): FetchDayResult => ({
  outcome,
  reason,
  contract: null,
  startPrice: null,
  payload: null,
});

async function fetchDriveDay(fileId: string): Promise<FetchDayResult> {
  const urls = [
    `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}&confirm=t`,
  ];
  let buf: Buffer | null = null;
  let lastError = "";
  for (const url of urls) {
    try {
      const res = await fetch(url, { redirect: "follow", headers: { "User-Agent": UA } });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const b = Buffer.from(await res.arrayBuffer());
      if (b.length >= 2 && b[0] === 0x50 && b[1] === 0x4b) {
        buf = b; // PK magic: a real zip
        break;
      }
      // Not a zip. Either the stored file itself is the Taifex 404 HTML page
      // (weekend/holiday fake, ~763 bytes) or Drive served an interstitial
      // virus-scan page; only a small HTML body counts as the fake file.
      const head = b.toString("utf8", 0, Math.min(b.length, 512)).trimStart();
      if (head.startsWith("<") && b.length < 100_000) {
        return fail("fake", `來源檔案非 zip（${b.length} bytes HTML，期交所 404 假檔）`);
      }
      lastError = `下載內容不是 zip（${b.length} bytes）`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  if (!buf) return fail("failed", `下載失敗：${lastError || "未知錯誤"}`);
  // Double check per spec: real zips are megabytes; anything tiny is fake.
  if (buf.length < 100_000) {
    return fail("fake", `來源檔案過小（${buf.length} bytes），非真實 zip`);
  }

  let raw: Buffer;
  try {
    raw = extractZipEntry(buf, ".rpt");
  } catch (e) {
    return fail("failed", e instanceof Error ? e.message : String(e));
  }

  // Parse the Big5 .rpt exactly like process.py did for the seed data.
  const text = new TextDecoder("big5").decode(raw);
  const lines = text.split(/\r?\n/);
  const volByExpiry = new Map<string, number>();
  const rows: { expiry: string; time: string; price: number; qty: number }[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const parts = line.split(",");
    if (parts.length < 6) continue;
    if ((parts[1] ?? "").trim() !== "TX") continue;
    const expiry = (parts[2] ?? "").trim();
    if (expiry.includes("/")) continue; // spread combo, not a single month
    const priceRaw = (parts[4] ?? "").trim();
    const qtyRaw = (parts[5] ?? "").trim();
    if (!priceRaw || !qtyRaw) continue;
    const price = Number(priceRaw);
    const qty = Number(qtyRaw) / 2; // source qty is B+S
    if (!Number.isFinite(price) || !Number.isFinite(qty)) continue;
    volByExpiry.set(expiry, (volByExpiry.get(expiry) ?? 0) + qty);
    rows.push({ expiry, time: (parts[3] ?? "").trim().padStart(6, "0"), price, qty });
  }
  let near = "";
  let best = -1;
  for (const [expiry, v] of volByExpiry) {
    if (v > best) {
      best = v;
      near = expiry;
    }
  }
  if (!near) return fail("failed", "檔案內無 TX 單月合約成交資料");

  const ticks: { sec: number; price: number; qty: number }[] = [];
  for (const r of rows) {
    if (r.expiry !== near) continue;
    const hh = Number(r.time.slice(0, 2));
    const mm = Number(r.time.slice(2, 4));
    const ss = Number(r.time.slice(4, 6));
    // Seconds from the previous calendar day 15:00 (night session start);
    // hours >= 15 are that evening, earlier hours are after midnight.
    const sec = hh >= 15 ? (hh - 15) * 3600 + mm * 60 + ss : 9 * 3600 + hh * 3600 + mm * 60 + ss;
    ticks.push({ sec, price: r.price, qty: r.qty });
  }
  ticks.sort((a, b) => a.sec - b.sec);
  const first = ticks[0];
  if (!first) return fail("failed", "近月合約無 tick 資料");

  const startPrice = first.price;
  const dt: number[] = [];
  const dp: number[] = [];
  const vol: number[] = [];
  let prevSec = 0;
  let prevPrice = startPrice;
  for (const t of ticks) {
    dt.push(t.sec - prevSec);
    dp.push(t.price - prevPrice);
    vol.push(t.qty);
    prevSec = t.sec;
    prevPrice = t.price;
  }
  return {
    outcome: "imported",
    reason: "",
    contract: near,
    startPrice,
    payload: JSON.stringify({ dt, dp, vol }),
  };
}

// ---- GitHub data cache (data/tx/<date>.json) --------------------------------
// File format (verified against b10036337/taifex-tx-chart):
// { symbol, date, contract, start_price, tick_count,
//   encoding: "varint(dt)+zigzag-varint(dp)+varint(vol), base64", data }
// where data is base64 of a byte stream holding, per tick, an unsigned
// LEB128 varint dt, a zigzag-varint dp, and a varint vol.

const GITHUB_REPO = "b10036337/taifex-tx-chart";
const GITHUB_ENCODING = "varint(dt)+zigzag-varint(dp)+varint(vol), base64";

function pushVarint(out: number[], value: number) {
  let v = value;
  do {
    let byte = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) byte += 128;
    out.push(byte);
  } while (v > 0);
}

function encodeVarintStream(dt: number[], dp: number[], vol: number[]): Buffer {
  const bytes: number[] = [];
  for (let i = 0; i < dt.length; i++) {
    pushVarint(bytes, dt[i] ?? 0);
    const d = dp[i] ?? 0;
    pushVarint(bytes, d >= 0 ? d * 2 : -d * 2 - 1); // zigzag
    pushVarint(bytes, vol[i] ?? 0);
  }
  return Buffer.from(bytes);
}

function decodeVarintStream(buf: Buffer): { dt: number[]; dp: number[]; vol: number[] } {
  const dt: number[] = [];
  const dp: number[] = [];
  const vol: number[] = [];
  let i = 0;
  const read = (): number => {
    let result = 0;
    let shift = 1;
    for (;;) {
      if (i >= buf.length) throw new Error("varint 串流意外結束");
      const byte = buf[i++] ?? 0;
      result += (byte % 128) * shift;
      if (byte < 128) break;
      shift *= 128;
      if (shift > 2 ** 42) throw new Error("varint 過長");
    }
    return result;
  };
  while (i < buf.length) {
    const t = read();
    const zz = read();
    const v = read();
    dt.push(t);
    dp.push(zz % 2 === 0 ? zz / 2 : -(zz + 1) / 2); // zigzag decode
    vol.push(v);
  }
  return { dt, dp, vol };
}

type GithubDayFile = {
  symbol?: string;
  date?: string;
  contract?: string;
  start_price?: number;
  tick_count?: number;
  encoding?: string;
  data?: string;
};

function parseGithubContent(content: string): GithubDayFile {
  let text = content.trim();
  if (!text.startsWith("{")) {
    // Delivered as base64 (the $file action-argument channel).
    text = Buffer.from(text, "base64").toString("utf8");
  }
  return JSON.parse(text) as GithubDayFile;
}

async function fetchGithubDay(date: string) {
  const path = `data/tx/${date}.json`;
  const urls = [
    `https://raw.githubusercontent.com/${GITHUB_REPO}/main/${path}`,
    `https://api.github.com/repos/${GITHUB_REPO}/contents/${path}`,
  ];
  let lastStatus = 0;
  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/vnd.github.raw+json" },
      });
      lastStatus = res.status;
      if (res.ok) {
        return { found: true, content: await res.text(), httpStatus: res.status, note: "" };
      }
      if (res.status === 404) break; // public repo: 404 = file absent, no point retrying
    } catch {
      // fall through to the next URL / the unavailable result
    }
  }
  return {
    found: false,
    content: null,
    httpStatus: lastStatus,
    note:
      lastStatus === 404
        ? "GitHub 資料快取無此日期檔案（404）"
        : `GitHub 直接讀取失敗（HTTP ${lastStatus || "連線錯誤"}）`,
  };
}

function decodeGithubDayFile(content: string) {
  const bad = (reason: string) => ({
    ok: false,
    reason,
    date: null,
    contract: null,
    startPrice: null,
    tickCount: null,
    payload: null,
  });
  let file: GithubDayFile;
  try {
    file = parseGithubContent(content);
  } catch (e) {
    return bad(`GitHub 檔案解析失敗：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!file.date || !file.contract || file.start_price == null || !file.data) {
    return bad("GitHub 檔案欄位不完整（缺 date/contract/start_price/data）");
  }
  let arrays: { dt: number[]; dp: number[]; vol: number[] };
  try {
    arrays = decodeVarintStream(Buffer.from(file.data, "base64"));
  } catch (e) {
    return bad(`varint 解碼失敗：${e instanceof Error ? e.message : String(e)}`);
  }
  if (file.tick_count != null && arrays.dt.length !== file.tick_count) {
    return bad(`tick 數不一致：檔案宣告 ${file.tick_count}，解碼得 ${arrays.dt.length}`);
  }
  return {
    ok: true,
    reason: "",
    date: file.date,
    contract: file.contract,
    startPrice: file.start_price,
    tickCount: arrays.dt.length,
    payload: JSON.stringify(arrays),
  };
}

function encodeGithubDayFile(args: {
  date: string;
  contract: string;
  startPrice: number;
  payload: string;
}) {
  const parsed = JSON.parse(args.payload) as { dt: number[]; dp: number[]; vol: number[] };
  const buf = encodeVarintStream(parsed.dt, parsed.dp, parsed.vol);
  const file = {
    symbol: "TX",
    date: args.date,
    contract: args.contract,
    start_price: args.startPrice,
    tick_count: parsed.dt.length,
    encoding: GITHUB_ENCODING,
    data: buf.toString("base64"),
  };
  return { fileName: `${args.date}.json`, content: JSON.stringify(file, null, 1) };
}

export const seedHandlers = definePrivilegedHandlers(SeedContracts, {
  unpackSeedPayload: () => {
    const bytes = Buffer.from(SEED_PAYLOAD_B64, "base64");
    return { json: gunzipSync(bytes).toString("utf8") };
  },
  listDriveFolder: ({ folderId }) => listDriveFolder(folderId),
  fetchDriveDay: ({ fileId }) => fetchDriveDay(fileId),
  fetchGithubDay: ({ date }) => fetchGithubDay(date),
  decodeGithubDayFile: ({ content }) => decodeGithubDayFile(content),
  encodeGithubDayFile: (args) => encodeGithubDayFile(args),
});
