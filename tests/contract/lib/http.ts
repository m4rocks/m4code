// Raw HTTP, for what `fetch` and `WebSocket` hide: an upgrade's status, and headers a browser would not let us set.

import { request } from "node:http";
import { randomBytes } from "node:crypto";

export type Raw = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

export function raw(address: string, path: string, headers: Record<string, string> = {}, method = "GET", body?: string | Buffer): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const [host, port] = address.split(":");
    const req = request({ host, port: Number(port), path, method, headers, timeout: 30_000 });
    req.on("response", (res) => {
      let text = "";
      res.setEncoding("utf8").on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode!, headers: res.headers, body: "" });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.end(body);
  });
}

/** What a WebSocket upgrade of `path` is answered with: 101, or the refusal. */
export function upgrade(address: string, path: string, headers: Record<string, string> = {}) {
  return raw(address, path, {
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
    ...headers,
  });
}
