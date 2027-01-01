import { mkdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import * as files from "node:fs/promises";
import { join } from "node:path";

import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { at, list } from "../base/json.ts";
import { refuse } from "../base/errors.ts";
import { descriptorOf } from "../rpc/host-methods.ts";
import { setClosed } from "../threads/end.ts";
import { closeTestHosts, type TestHost, testHost } from "../test-host.ts";
import { supportFolder } from "./captures.ts";
import { hexForwarder } from "./forward.ts";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof files>();
  return { ...real, lstat: vi.fn(real.lstat) };
});

/** The one clock of a test, which files and the forwarder share: real file times are too coarse to order by. */
const clock = { now: 0 };
const later = () => ++clock.now;
const touch = (path: string) => utimesSync(join(path, "annotation.json"), later() / 1000, clock.now / 1000);

const before = process.env.HEX_APPLICATION_SUPPORT_DIR;

afterEach(async () => {
  vi.restoreAllMocks();
  await closeTestHosts();
  process.env.HEX_APPLICATION_SUPPORT_DIR = before;
});

async function hex() {
  const h = await testHost();
  const support = join(h.folder, "hex");
  const captures = join(support, "annotations");
  mkdirSync(captures, { recursive: true });
  writeFileSync(join(support, "settings.json"), "{}");
  process.env.HEX_APPLICATION_SUPPORT_DIR = support;
  clock.now = 1_700_000_000_000;
  const { look } = hexForwarder(h.host, later);
  const sent: { to: string; text: string; files: number; steer: boolean; unasked: boolean | undefined }[] = [];
  const deliver = vi.spyOn(h.host.sessions, "deliver").mockImplementation((to, message, steer, unasked) =>
    void sent.push({ to, text: message.text, files: message.attachments.length, steer, unasked }),
  );
  return { h, support, captures, sent, deliver, tick: () => Effect.runPromise(look) };
}

interface Made {
  readonly words?: string | null;
  readonly sheet?: string | null;
  readonly finished?: boolean;
}

function capture(folder: string, at: number, { words = `[hex-annotate] ${at}`, sheet = "contact-sheet.webp", finished = true }: Made = {}): string {
  const path = join(folder, `${at}-ab.hexannotation`);
  mkdirSync(path, { recursive: true });
  if (words !== null) writeFileSync(join(path, "summary.md"), `${words}\n`);
  if (sheet !== null) writeFileSync(join(path, sheet), `picture ${at}`);
  if (finished) {
    writeFileSync(join(path, "annotation.json"), "{}");
    touch(path);
  }
  return path;
}

const choose = (h: TestHost, id: string | null) => void h.host.settings.set([["hex_session", id]], false);
const stored = (h: TestHost) => Number(h.host.db.prepare("SELECT COUNT(*) AS n FROM attachments").get()?.["n"]);

describe("forwarding Hex captures", () => {
  it("sends a new capture once, with its picture, and never the old ones", async () => {
    const { h, captures, tick, deliver } = await hex();
    deliver.mockRestore();
    const { id } = h.add();
    capture(captures, 1, { words: "old" });
    choose(h, id);
    await tick();
    const path = capture(captures, 2, { words: "[hex-annotate 0:07] look here" });
    await tick();
    // Hex may rewrite the file in place.
    writeFileSync(join(path, "annotation.json"), '{"again":true}');
    await tick();
    await expect.poll(() => h.agents[0]?.prompts.length, { timeout: 15_000 }).toBe(1);
    expect(h.agents[0]?.promptText(0)).toContain("[hex-annotate 0:07] look here\n\n[image 1: contact-sheet.webp]");
    expect(h.agents[0]?.promptText(0)).not.toContain("old");
    const blocks = list(at(h.agents[0]?.prompts[0]?.params, "prompt"));
    expect(blocks).toContainEqual({ type: "image", mimeType: "image/webp", data: Buffer.from("picture 2").toString("base64") });
    expect(stored(h)).toBe(1);
  });

  it("waits for a capture to finish, and sends several oldest first", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    const path = capture(captures, 30, { sheet: null, finished: false });
    await tick();
    expect(sent).toEqual([]);
    writeFileSync(join(path, "annotation.json"), "{}");
    capture(captures, 4, { sheet: "contact-sheet.png" });
    capture(captures, 50, { words: null, sheet: null });
    await tick();
    expect(sent.map(({ text, files }) => [text, files])).toEqual([
      ["[hex-annotate] 4\n\n[image 1: contact-sheet.png]", 1],
      ["[hex-annotate] 30", 0],
      [`[hex-annotate · ${join(captures, "50-ab.hexannotation")}]`, 0],
    ]);
  });

  it("sends a capture that was still being made when the session was chosen", async () => {
    const { h, captures, sent, tick } = await hex();
    const path = capture(captures, 1, { sheet: null, finished: false });
    choose(h, h.add().id);
    await tick();
    writeFileSync(join(path, "annotation.json"), "{}");
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("follows the setting: moved to the new session only, and nothing from while it was off", async () => {
    const { h, captures, sent, tick } = await hex();
    const first = h.add().id;
    const second = h.add().id;
    choose(h, first);
    await tick();
    // Finished for the first session, but the user moved on before it was sent.
    capture(captures, 1);
    choose(h, second);
    await tick();
    expect(sent).toEqual([]);
    capture(captures, 10);
    await tick();
    expect(sent.map(({ to }) => to)).toEqual([second]);
    choose(h, null);
    await tick();
    capture(captures, 2);
    await tick();
    choose(h, first);
    await tick();
    expect(sent).toHaveLength(1);
    capture(captures, 3);
    await tick();
    expect(sent.map(({ to }) => to)).toEqual([second, first]);
  });

  it("turns itself off for a closed or deleted session, sending nothing", async () => {
    const { h, captures, sent, tick } = await hex();
    const closed = h.add().id;
    h.host.db.setStamp(closed, "closed", 1);
    const subagent = h.add({ parentId: h.add().id }).id;
    for (const id of [closed, "gone", subagent]) {
      choose(h, id);
      capture(captures, 1);
      await tick();
      expect(h.host.settings.current.hex_session).toBeNull();
    }
    expect([sent.length, stored(h)]).toEqual([0, 0]);
  });

  it("follows the user's choice to steer or queue, always as a message nobody asked to send now", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add({ status: "working" }).id);
    await tick();
    capture(captures, 1, { sheet: null });
    await tick();
    h.host.settings.set([["follow_up", "queue"]], false);
    capture(captures, 2, { sheet: null });
    await tick();
    expect(sent.map(({ steer, unasked }) => [steer, unasked])).toEqual([[true, true], [false, true]]);
  });

  it("starts over when the user leaves a session and comes back between two looks", async () => {
    const { h, captures, sent, tick } = await hex();
    const first = h.add().id;
    for (const between of [h.add().id, null]) {
      choose(h, first);
      await tick();
      choose(h, between);
      capture(captures, between === null ? 1 : 2);
      choose(h, first);
      await tick();
      await tick();
    }
    expect(sent).toEqual([]);
  });

  it("sends a capture finished after the session was chosen but before the first look", async () => {
    const { h, captures, sent, tick } = await hex();
    capture(captures, 1);
    choose(h, h.add().id);
    capture(captures, 2, { sheet: null });
    await tick();
    expect(sent.map(({ text }) => text)).toEqual(["[hex-annotate] 2"]);
  });

  it("never sends a capture to a second session, though Hex writes its marker again", async () => {
    const { h, captures, sent, tick } = await hex();
    const first = h.add().id;
    choose(h, first);
    await tick();
    const path = capture(captures, 1);
    await tick();
    choose(h, h.add().id);
    touch(path);
    await tick();
    await tick();
    expect(sent.map(({ to }) => to)).toEqual([first]);
  });

  it("keeps a capture for the session it was finished for, when the user moves on during the look", async () => {
    const { h, captures, sent, tick } = await hex();
    const second = h.add().id;
    choose(h, h.add().id);
    await tick();
    const path = capture(captures, 1);
    const real = vi.mocked(files.lstat).getMockImplementation()!;
    vi.mocked(files.lstat).mockImplementationOnce((async (marker: string) => {
      const info = await real(marker);
      choose(h, second);
      capture(captures, 2, { sheet: null });
      return info;
    }) as typeof files.lstat);
    await tick();
    touch(path);
    await tick();
    expect(sent.map(({ to, text }) => [to, text])).toEqual([[second, "[hex-annotate] 2"]]);
  });

  it("takes no old capture for new when its folder was away at first", async () => {
    const { h, captures, sent, tick } = await hex();
    capture(captures, 1);
    renameSync(captures, `${captures}-away`);
    choose(h, h.add().id);
    await tick();
    renameSync(`${captures}-away`, captures);
    await tick();
    expect(sent).toEqual([]);
    capture(captures, 2);
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("still sends a new capture whose marker could not be read at the first look", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    capture(captures, 1);
    vi.mocked(files.lstat).mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "EBUSY" }));
    await tick();
    expect(sent).toEqual([]);
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("goes by the folder, not the clock, once it has looked: a network drive's clock may be slow", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    utimesSync(join(capture(captures, 1), "annotation.json"), 1, 1);
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("sends no summary over its limit", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    capture(captures, 1, { words: "x".repeat(1024 * 1024 + 1) });
    await tick();
    expect(sent).toEqual([]);
  });

  it("stays off for a session closed and reopened between two looks", async () => {
    const { h, captures, sent, tick } = await hex();
    const { id } = h.add();
    choose(h, id);
    await tick();
    setClosed(h.host, id, true);
    setClosed(h.host, id, false);
    capture(captures, 1);
    await tick();
    expect([sent.length, h.host.settings.current.hex_session]).toEqual([0, null]);
  });

  it("sends nothing while Hex is not installed, whose button is gone then", async () => {
    const { h, support, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    rmSync(join(support, "settings.json"));
    capture(captures, 1);
    await tick();
    expect(sent).toEqual([]);
    writeFileSync(join(support, "settings.json"), "{}");
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("is not held up by a capture whose marker cannot be read, nor takes an old one for new", async () => {
    const { h, captures, sent, tick } = await hex();
    const real = vi.mocked(files.lstat).getMockImplementation()!;
    let locked = "1-ab";
    vi.mocked(files.lstat).mockImplementation(((path: string) =>
      locked !== "" && path.includes(locked) ? Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })) : real(path)) as typeof files.lstat);
    try {
      capture(captures, 1);
      choose(h, h.add().id);
      await tick();
      capture(captures, 2, { sheet: null });
      capture(captures, 3, { sheet: null });
      locked = "2-ab";
      await tick();
      expect(sent.map(({ text }) => text)).toEqual(["[hex-annotate] 3"]);
      locked = "";
      await tick();
      expect(sent.map(({ text }) => text)).toEqual(["[hex-annotate] 3", "[hex-annotate] 2"]);
    } finally {
      vi.mocked(files.lstat).mockImplementation(real);
    }
  });

  it("asks again about the sign-in when the session moved to another agent meanwhile", async () => {
    const { h, captures, sent, tick } = await hex();
    const { id } = h.add();
    const asked: string[] = [];
    vi.spyOn(h.host.harnesses, "refuseSignedOut").mockImplementation((harness) =>
      Effect.sync(() => {
        asked.push(harness);
        if (asked.length === 1) h.host.db.prepare("UPDATE threads SET harness = 'codex' WHERE id = ?1").run(id);
      }),
    );
    choose(h, id);
    await tick();
    capture(captures, 1);
    await tick();
    expect(sent).toEqual([]);
    await tick();
    expect([asked, sent.length]).toEqual([["claude", "codex"], 1]);
  });

  it("tries again when a capture could not be handed over", async () => {
    const { h, captures, sent, deliver, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    capture(captures, 1);
    deliver.mockImplementationOnce(() => {
      throw new Error("no");
    });
    await tick();
    expect(sent).toEqual([]);
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("takes only what Hex itself writes: its names, and files that are not links", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    const junk = join(captures, "junk.hexannotation");
    mkdirSync(junk);
    writeFileSync(join(junk, "annotation.json"), "{}");
    mkdirSync(join(captures, "5-ab.hexannotation", "annotation.json"), { recursive: true });
    const secret = join(h.folder, "secret");
    writeFileSync(secret, "secret");
    const linked = capture(captures, 1, { words: null, sheet: null });
    const sheet = capture(captures, 2, { sheet: null });
    let links = true;
    try {
      symlinkSync(secret, join(linked, "summary.md"));
      symlinkSync(secret, join(sheet, "contact-sheet.webp"));
    } catch {
      // Windows lets only some users make links.
      links = false;
      rmSync(linked, { recursive: true });
    }
    await tick();
    expect(sent.map(({ text, files: count }) => [text, count])).toEqual([["[hex-annotate] 2", 0]]);
    if (process.platform !== "win32") expect(links).toBe(true);
  });

  it("waits while the session asks the user something, whose question a message would dismiss", async () => {
    const { h, captures, sent, tick } = await hex();
    const { id } = h.add({ status: "needsYou" });
    choose(h, id);
    await tick();
    capture(captures, 1);
    await tick();
    expect([sent.length, stored(h)]).toEqual([0, 0]);
    h.host.db.setStatus(id, "idle", null, false);
    await tick();
    expect(sent).toHaveLength(1);
  });

  it("attaches no empty picture", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    const path = capture(captures, 1, { sheet: "contact-sheet.png", finished: false });
    writeFileSync(join(path, "contact-sheet.webp"), "");
    writeFileSync(join(path, "annotation.json"), "{}");
    await tick();
    expect(sent.map(({ text }) => text)).toEqual(["[hex-annotate] 1\n\n[image 1: contact-sheet.png]"]);
  });

  it("retries while the agent is signed out, storing nothing until it is sent", async () => {
    const { h, captures, sent, tick } = await hex();
    let signedOut = true;
    const asked = vi.spyOn(h.host.harnesses, "refuseSignedOut").mockImplementation(() =>
      signedOut ? refuse("unauthorized", "Sign in.") : Effect.void,
    );
    vi.spyOn(h.host.harnesses, "isSignedOut").mockImplementation(() => signedOut);
    choose(h, h.add().id);
    await tick();
    capture(captures, 1);
    await tick();
    await tick();
    // Not asked again at once: each question may run the agent's CLI.
    expect(asked).toHaveBeenCalledTimes(1);
    expect([sent.length, stored(h)]).toEqual([0, 0]);
    signedOut = false;
    clock.now += 1;
    await tick();
    expect([sent.length, stored(h)]).toEqual([1, 1]);
  });

  it("respects a setting changed while it waited", async () => {
    const { h, captures, sent, tick } = await hex();
    const first = h.add().id;
    const second = h.add().id;
    let meanwhile: string | null = null;
    vi.spyOn(h.host.harnesses, "refuseSignedOut").mockImplementation(() => Effect.sync(() => choose(h, meanwhile)));
    choose(h, first);
    await tick();
    capture(captures, 1);
    await tick();
    expect([sent.length, stored(h)]).toEqual([0, 0]);
    await tick();
    choose(h, first);
    await tick();
    capture(captures, 2);
    meanwhile = second;
    await tick();
    await tick();
    // It was made for the first session, so the second never gets it.
    expect([sent.length, stored(h)]).toEqual([0, 0]);
  });

  it("does not let one unreadable or vanished capture hold back the rest", async () => {
    const { h, captures, sent, tick } = await hex();
    choose(h, h.add().id);
    await tick();
    // A summary that cannot be read, as a folder cannot.
    const bad = capture(captures, 1, { words: null });
    mkdirSync(join(bad, "summary.md"));
    capture(captures, 2);
    await tick();
    expect(sent.map(({ text }) => text)).toEqual([expect.stringContaining("[hex-annotate] 2")]);
    rmSync(join(bad, "summary.md"), { recursive: true });
    await tick();
    expect(sent).toHaveLength(2);
  });

  it("reads the folder chosen in Hex, from settings with a byte order mark, and starts over there", async () => {
    const { h, support, sent, tick } = await hex();
    const chosen = join(h.folder, "chosen");
    capture(chosen, 1);
    choose(h, h.add().id);
    await tick();
    writeFileSync(join(support, "settings.json"), `\uFEFF${JSON.stringify({ capture: { folder: chosen } })}`);
    await tick();
    capture(chosen, 2, { sheet: null });
    await tick();
    expect(sent.map(({ text }) => text)).toEqual(["[hex-annotate] 2"]);
    // A half-written settings file is waited out, not taken for the default folder.
    writeFileSync(join(support, "settings.json"), "{");
    capture(chosen, 3, { sheet: null });
    await tick();
    writeFileSync(join(support, "settings.json"), JSON.stringify({ capture: { folder: chosen } }));
    await tick();
    expect(sent.map(({ text }) => text)).toEqual(["[hex-annotate] 2", "[hex-annotate] 3"]);
  });

  it("offers the capability only where Hex is installed", async () => {
    const { h, support } = await hex();
    expect(descriptorOf(h.host).capabilities).toContain("hex-annotate");
    rmSync(join(support, "settings.json"));
    expect(descriptorOf(h.host).capabilities).not.toContain("hex-annotate");
  });

  it("finds Hex's support folder on each system", () => {
    expect(supportFolder({ HEX_APPLICATION_SUPPORT_DIR: "x" })).toBe("x");
    expect(supportFolder({ APPDATA: "a" }, "win32")).toBe(join("a", "hex"));
    expect(supportFolder({ XDG_DATA_HOME: "d" }, "linux")).toBe(join("d", "hex"));
    expect(supportFolder({}, "darwin")).toContain(join("Application Support", "hex"));
  });
});
