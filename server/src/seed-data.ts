// Seed payload placeholder — the real file embeds the verified TX near-month
// compact tick JSON as gzip+base64 (SEED_PAYLOAD_B64, ~3.1 MB) and is NOT
// committed to this backup because it is the tick dataset itself.
//
// To restore it: take ~/workspace/taifex/out/tx_near_month_compact.json,
// gzip it, base64-encode the gzip bytes, split into string chunks, and export
// them as `export const SEED_PAYLOAD_B64: string = [ ...chunks ].join("")`
// (see README.md「資料如何重新匯入」). server/src/privileged.ts gunzips it
// at seed time; server/src/actions.ts (seedData) imports it into the DB.
export const SEED_PAYLOAD_B64: string = "";
