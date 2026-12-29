/**
 * `--pair`: asks the host running on this data folder for a pairing code and prints it, for a server with no window to
 * show one. It connects as the owner, with the token in `host.json`, which only the host's own user can read.
 */
import { WebSocket } from "ws";
import { encode } from "uqr";

import type { Pairing } from "@/protocol/Pairing";
import type { SystemChecks } from "@/protocol/SystemChecks";

import { messageOf } from "./base/errors.ts";
import { PROTOCOL_VERSION } from "./base/protocol.ts";
import { readAdvert } from "./core/advert.ts";
import { readOptions } from "./core/options.ts";

const PATIENCE_MS = 30_000;

/** The hosted web client a phone opens to pair, as src/pairing/pairing.ts names it. */
const HOSTED_WEB_URL = "https://code.m4.rocks";

/** The quiet zone around the code, in modules. */
const QR_BORDER = 2;

/**
 * Renders `text` as a compact QR code for a terminal: two module rows per line, a black module as a block and a white
 * one as a space, with a quiet zone around it. Deterministic: the same text always renders the same lines.
 */
export function renderTerminalQr(text: string): string {
  const { size, data } = encode(text, { border: QR_BORDER });
  const lines: string[] = [];
  for (let row = 0; row < size; row += 2) {
    let line = "";
    for (let col = 0; col < size; col++) {
      const top = data[row]?.[col] === true;
      const bottom = data[row + 1]?.[col] === true;
      line += top ? (bottom ? "█" : "▀") : bottom ? "▄" : " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/**
 * The link a phone scans to pair with the host at `url` with `code`: the hosted client told which host and which code,
 * built the way src/pairing/pairing.ts builds it. An `m4code://` link already carries both. Null when `url` is neither
 * an http(s) address nor such a link.
 */
export function pairingLink(url: string, code: string): string | null {
  if (url.startsWith("m4code://")) return url;
  if (!/^https?:\/\//.test(url)) return null;
  const link = new URL(HOSTED_WEB_URL);
  link.searchParams.set("host", new URL(url).host);
  link.searchParams.set("code", code);
  return link.toString();
}

/** Makes the calls in turn over one socket, each with its own timeout. Shared with `--update`. */
export async function connect(url: string, patienceMs: number = PATIENCE_MS): Promise<{ call: <T>(method: string) => Promise<T>; close: () => void }> {
  const socket = new WebSocket(url);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  let last = 0;
  const call = <T>(method: string): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = ++last;
      const late = setTimeout(() => reject(new Error(`The host did not answer ${method}.`)), patienceMs);
      socket.on("message", (data) => {
        const answer = JSON.parse((data as Buffer).toString("utf8")) as { id?: unknown; result?: T; error?: { message: string } };
        if (answer.id !== id) return;
        clearTimeout(late);
        if (answer.error !== undefined) reject(new Error(answer.error.message));
        else resolve(answer.result as T);
      });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }));
    });
  return { call, close: () => socket.close() };
}

/** Connects to the host running on `data` as its owner, with the token in `host.json`; null when none is running. */
export async function connectOwner(data: string, patienceMs: number = PATIENCE_MS) {
  const advert = readAdvert(data);
  if (advert === null) return null;
  return connect(`${advert.url}?protocol=${PROTOCOL_VERSION}&token=${advert.token}`, patienceMs).catch(() => null);
}

/** Answers the exit code. */
export async function runPair(argv: readonly string[]): Promise<number> {
  const options = readOptions(argv);
  if ("message" in options) {
    process.stderr.write(`m4code: ${options.message}\n`);
    return 2;
  }
  const host = await connectOwner(options.data);
  if (host === null) {
    process.stderr.write(`m4code: no host is running on ${options.data}. Start it first.\n`);
    return 1;
  }
  try {
    const { code, url } = await host.call<Pairing>("devices.pair");
    const lines = [`Pairing code: ${code} (valid for 5 minutes)`];
    const https = url.startsWith("https://");
    // Without an address other machines can reach, `url` is this machine's own or a `m4code://` link.
    const reachable = https || (url.startsWith("http://") && !url.startsWith("http://127."));
    if (reachable) {
      const address = new URL(url).host;
      lines.push(`Host: ${address}`, "On a computer: Settings > Devices > Add > Join with a code, then enter the host and the code.");
      if (https) lines.push("On a phone or in a browser: open https://code.m4.rocks and enter the same two.");
    } else {
      lines.push("This host is not on your tailnet, so other devices cannot reach it. Connect Tailscale on this machine.");
    }
    if (!https) {
      const { tailscale } = await host.call<SystemChecks>("platform.checks");
      if (tailscale.httpsError !== null) lines.push(`Tailscale HTTPS failed: ${tailscale.httpsError}`);
      lines.push("Phones and browsers need Tailscale HTTPS: run `sudo tailscale set --operator=$USER`, then restart m4code.");
    }
    lines.push("Where you enter it you choose what this computer may do: Full access or Controlled only.");
    // The QR goes above the words, on a terminal or when `--qr` asks for it even into a pipe; piped without the flag
    // the output is exactly the words, as the scripts reading it expect.
    const link = pairingLink(url, code);
    const qr = link !== null && (process.stdout.isTTY === true || argv.includes("--qr")) ? [renderTerminalQr(link), ""] : [];
    process.stdout.write([...qr, ...lines].join("\n") + "\n");
    return 0;
  } catch (error) {
    process.stderr.write(`m4code: ${messageOf(error)}\n`);
    return 1;
  } finally {
    host.close();
  }
}
