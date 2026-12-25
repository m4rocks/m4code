import { isIP } from "node:net";

import { type Failure, failure } from "../base/errors.ts";
import { appDataDir } from "../datadir.ts";

export interface Address {
  readonly ip: string;
  readonly port: number;
}

/** An address as it goes into a URL. */
export const showAddress = ({ ip, port }: Address): string => (isIP(ip) === 6 ? `[${ip}]:${port}` : `${ip}:${port}`);

export const isLoopback = (ip: string): boolean => ip === "::1" || (isIP(ip) === 4 && ip.startsWith("127."));

export interface Options {
  readonly data: string;
  readonly bind: Address;
  /** The user asked for an address other machines can reach. */
  readonly allowAnyBind: boolean;
}

const parsePort = (raw: string): number | null => (/^\+?\d+$/.test(raw) && Number(raw) <= 0xffff ? Number(raw) : null);

function parseAddress(raw: string): Address | null {
  const found = /^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/.exec(raw);
  const [ip, port] = [found?.[1] ?? found?.[2], parsePort(found?.[3] ?? "")];
  if (ip === undefined || port === null || isIP(ip) !== (found?.[1] === undefined ? 4 : 6)) return null;
  return { ip, port };
}

/** How the host was asked to start: `--data`, `--port`, `--bind` and `--allow-bind`. */
export function readOptions(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Options | Failure {
  const value = (flag: string): string | null => {
    const at = args.indexOf(flag);
    return at < 0 ? null : (args[at + 1] ?? null);
  };
  const data = value("--data") ?? appDataDir();
  const allowAnyBind = args.includes("--allow-bind");
  const asked = value("--port");
  const port = asked === null ? parsePort(env["M4CODE_HOST_PORT"] ?? "") : parsePort(asked);
  if (asked !== null && port === null) return failure(`--port ${asked} is not a port number`);
  const wantedBind = value("--bind");
  const bind = wantedBind === null ? { ip: "127.0.0.1", port: port ?? 0 } : parseAddress(wantedBind);
  if (bind === null) return failure(`--bind ${wantedBind} is not an address like 127.0.0.1:8734`);
  return { data, bind, allowAnyBind };
}
