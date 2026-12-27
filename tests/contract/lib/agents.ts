// Stand-in ACP agents for what the fake agent cannot play.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { fakeAgent } from "./env.ts";
import type { Host } from "./host.ts";

/** A stand-in agent that starts only once a file is there, for what happens to a session while its agent starts. */
export function gatedAgent(host: Host): { server: string; open: () => void } {
  const gate = join(host.folders.root, "gate-" + Math.random().toString(36).slice(2));
  const script = join(host.folders.root, "gated-agent.mjs");
  writeFileSync(script, `
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
const [gate, program, ...args] = process.argv.slice(2);
const start = () => spawn(program, args, { stdio: "inherit" }).on("exit", (code) => process.exit(code ?? 1));
const timer = setInterval(() => {
  if (existsSync(gate)) { clearInterval(timer); start(); return; }
  // A host that dies before the gate opens must not leave this waiting for ever.
  try { process.kill(process.ppid, 0); } catch { process.exit(0); }
}, 25);
`);
  return { server: `node ${script} ${gate} ${fakeAgent()}`, open: () => writeFileSync(gate, "") };
}

const seenFile = (host: Host, piece: number | "") => join(host.folders.root, `seen-${piece}`);

/** Lets {@link pictureAgent} go on after its `piece`th streamed piece, counting from 0. */
export const seen = (host: Host, piece: number) => writeFileSync(seenFile(host, piece), "");

/**
 * An agent whose tool answers with a picture, which streams a message and a thought a piece at a time, each after the
 * first once {@link seen} says the one before it arrived (the host may send two that come together as one), and which can
 * run out of usage the way a harness does: an error that is not ACP's `-32000` (that one means "sign in"). A prompt
 * holding `stubborn` it never answers, and it heeds no cancel. Everything else it echoes.
 */
export function pictureAgent(host: Host): string {
  const script = join(host.folders.root, "picture-agent.mjs");
  writeFileSync(script, `
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const update = (sessionId, u) => send({ method: "session/update", params: { sessionId, update: u } });
let sent = 0;
const wait = async () => {
  const gate = ${JSON.stringify(seenFile(host, ""))} + sent++;
  while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 10));
};
createInterface({ input: process.stdin }).on("line", async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  if (method === "session/new") return send({ id, result: { sessionId: "p1" } });
  if (method !== "session/prompt") return send({ id, result: {} });
  const text = params.prompt.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (text.includes("stubborn")) return;
  if (text.includes("exhaust")) return send({ id, error: { code: -32603, message: "You've hit your usage limit. Your limit resets at 5pm." } });
  if (text.includes("picture")) {
    update("p1", { sessionUpdate: "tool_call", toolCallId: "shot", title: "Screenshot", kind: "other", status: "completed",
      content: [{ type: "content", content: { type: "text", text: "taken" } }, { type: "content", content: { type: "image", data: "aGVsbG8=", mimeType: "image/png" } }] });
  }
  if (text.includes("stream")) {
    for (const piece of ["th\\u00e9 ", "\\u{1F389} ", "end"]) {
      update("p1", { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: piece } });
      await wait();
    }
    for (const piece of ["one ", "two ", "three"]) {
      update("p1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } });
      await wait();
    }
  } else update("p1", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok: " + text } });
  send({ id, result: { stopReason: "end_turn" } });
}).on("close", () => process.exit(0));
`);
  return `node ${script}`;
}
