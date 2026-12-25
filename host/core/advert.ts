import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { at, text } from "../base/json.ts";
import { replaceFile } from "../datadir.ts";

/** Where a running host says how to reach it, for a second app on the same data folder. */
export const advertPath = (data: string): string => join(data, "host.json");

export interface Advert {
  readonly url: string;
  readonly http: string;
  readonly token: string;
  readonly pid: number;
}

/** The temporary file is made readable by its owner only, so the token never is by anyone else, not even for the moment
 * between writing it and changing its mode. */
export function writeAdvert(path: string, advert: Advert): void {
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    const file = openSync(temporary, "wx", 0o600);
    try {
      writeSync(file, JSON.stringify(advert));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    replaceFile(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function readAdvert(data: string): { readonly url: string; readonly token: string } | null {
  try {
    const advert: unknown = JSON.parse(readFileSync(advertPath(data), "utf8"));
    const [url, token] = [text(at(advert, "url")), text(at(advert, "token"))];
    return url === null || token === null ? null : { url, token };
  } catch {
    return null;
  }
}
