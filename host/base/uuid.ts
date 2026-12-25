import { randomBytes } from "node:crypto";

let lastMs = 0;
let counter = 0;

/** A version 7 UUID: sortable by when it was made, also within one millisecond. */
export function v7(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  if (now > lastMs) {
    lastMs = now;
    // Half the range is left free, so counting up inside a millisecond does not run out.
    counter = ((bytes[6] ?? 0) << 3) | ((bytes[7] ?? 0) & 7);
  } else {
    counter++;
    if (counter > 0xfff) {
      counter = 0;
      lastMs++;
    }
  }
  bytes.writeUIntBE(lastMs, 0, 6);
  bytes[6] = 0x70 | (counter >> 8);
  bytes[7] = counter & 0xff;
  bytes[8] = 0x80 | ((bytes[8] ?? 0) & 0x3f);
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
