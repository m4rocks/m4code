/** Ids and clocks the persisted state shares. */
import { randomFillSync, randomUUID } from "node:crypto";

export type Id = string;

/** Unix seconds. */
export const now = (): number => Math.floor(Date.now() / 1000);

export const nowMs = (): number => Date.now();

export const newId = (): Id => randomUUID();

let lastMs = 0;
let counter = 0;

/** A version 7 UUID: ids made later sort later, also within one millisecond. */
export function uuidV7(): Id {
  const bytes = randomFillSync(new Uint8Array(16));
  const time = Date.now();
  if (time > lastMs) {
    lastMs = time;
    // Leaves room to count up within the millisecond.
    counter = ((bytes[6]! << 8) | bytes[7]!) & 0x7ff;
  } else if (++counter > 0xfff) {
    lastMs++;
    counter = 0;
  }
  let ms = lastMs;
  for (let at = 5; at >= 0; at--) {
    bytes[at] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = 0x70 | (counter >> 8);
  bytes[7] = counter & 0xff;
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
