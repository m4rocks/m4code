import { describe, expect, it } from "vite-plus/test";

import { parseRfc3339 } from "./rfc3339.ts";

describe("an RFC 3339 time", () => {
  it("is unix seconds", () => {
    expect(parseRfc3339("1970-01-01T00:00:00Z")).toBe(0);
    expect(parseRfc3339("2026-10-05T14:10:53.395Z")).toBe(1791209453);
    expect(parseRfc3339("2026-10-05T16:10:53+02:00")).toBe(1791209453);
  });

  it("is nothing when it is not one", () => {
    for (const value of ["nope", "2026-10-05", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "2026-10-05T24:00:00Z", 5, null]) {
      expect(parseRfc3339(value)).toBeNull();
    }
  });
});
