// Privileged (host-capable) functions for this space.
//
// Action code runs in a portable sandbox and may not import Node/Bun host
// modules. Decompressing the embedded seed payload needs node:zlib, so it
// lives here behind a typed contract; actions call it through
// ctx.executePrivileged with the descriptors generated into
// @space/privileged.

import { gunzipSync } from "node:zlib";
import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";
import { SEED_PAYLOAD_B64 } from "./seed-data";

export const SeedContracts = definePrivilegedContracts({
  unpackSeedPayload: {
    request: z.object({}),
    response: z.object({ json: z.string() }),
    timeoutMs: 120_000,
  },
});

export const seedHandlers = definePrivilegedHandlers(SeedContracts, {
  unpackSeedPayload: () => {
    const bytes = Buffer.from(SEED_PAYLOAD_B64, "base64");
    return { json: gunzipSync(bytes).toString("utf8") };
  },
});
