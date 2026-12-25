// A data folder the old Rust host wrote, opened by the new host, worked in, and opened again by the old host.

import { describe, expect, test } from "vite-plus/test";

import { eventually, InteropHost } from "./lib/host.ts";
import { CONFIGURED, SKIP_REASON } from "./lib/env.ts";
import type { Json } from "../contract/lib/client.ts";

const skipped = !CONFIGURED;

describe.skipIf(skipped)(`data folder written by the old host (${SKIP_REASON})`, () => {
  test(
    "sessions, entries, queue, settings, tokens and devices survive the new host, work goes on, and the old host reopens it",
    async () => {
      const old = await InteropHost.start("old", { name: "old-data" });
      const owner = await old.connect();
      const envId = owner.welcome.host.environmentId as string;
      const phone = await old.pair("old phone");
      const tablet = await old.pair("old tablet", ["read", "write"]);

      await owner.call("settings.set", {
        updates: [
          { path: "client.theme", value: "midnight" },
          { path: "notify_finished", value: false },
          { path: "new_session.permission_mode", value: "auto" },
          { path: "shell", value: process.platform === "win32" ? "cmd.exe" : "/bin/sh" },
        ],
      });

      const thread = await owner.chat(old.work, "from the old host");
      const queuedThread = await owner.create(old.work);
      await owner.call("message.send", { threadId: queuedThread.id, text: "please approve this", attachments: [], steer: false });
      await owner.pendingOf(queuedThread.id, "permission");
      expect(await owner.send(queuedThread.id, "queued on the old host")).toMatchObject({ queued: true });
      await owner.until("the queued message in the store", () => owner.states[queuedThread.id]?.queued?.some((q: Json) => q.text === "queued on the old host"));
      await owner.close();

      const migrations = old.db((db) => db.prepare("SELECT ordinal, name FROM migrations ORDER BY ordinal").all() as { ordinal: number; name: string }[]);
      expect(migrations.length).toBeGreaterThanOrEqual(17);
      expect(migrations.map((m) => m.ordinal)).toEqual(migrations.map((_, i) => i + 1));
      expect(migrations.every((m) => /^\d{4}_[a-z0-9_]+$/.test(m.name))).toBe(true);
      const queuedRows = old.db((db) => db.prepare("SELECT text, state FROM queued_messages").all() as { text: string; state: string }[]);
      expect(queuedRows.filter((row) => row.state === "queued").map((row) => row.text)).toEqual(["queued on the old host"]);
      const deviceNames = old.db((db) => (db.prepare("SELECT name FROM devices ORDER BY name").all() as { name: string }[]).map((d) => d.name));
      expect(deviceNames).toEqual(expect.arrayContaining(["old phone", "old tablet"]));

      await old.stop();

      const fresh = await InteropHost.start("new", { folders: old.folders, name: "new-on-old-data" });
      const phoneClient = await fresh.connect({ clientKind: "mobile", clientId: "old-phone-client", deviceName: "old phone" }, phone.token);
      expect(phoneClient.welcome.host.environmentId).toBe(envId);
      const devices = await phoneClient.call("devices.list");
      expect(devices.map((d: Json) => d.name)).toEqual(expect.arrayContaining(["old phone", "old tablet"]));

      const settings = await phoneClient.call("settings.get");
      expect(settings).toMatchObject({
        client: { theme: "midnight" },
        notify_finished: false,
        new_session: { permission_mode: "auto" },
        shell: process.platform === "win32" ? "cmd.exe" : "/bin/sh",
      });

      const listed = await phoneClient.call("threads.get", { id: thread.id });
      expect(listed.summary).toMatchObject({ id: thread.id, title: "from the old host" });
      expect(listed.entries).toContainEqual({ User: "from the old host" });
      expect(listed.entries).toContainEqual({ Agent: "ok: from the old host" });
      expect((await phoneClient.call("threads.get", { id: queuedThread.id })).entries).toContainEqual({ User: "please approve this" });

      // The queue kept its message and the new host sends it when the session starts again.
      await eventually(
        "the queued message sent after the switch",
        async () => fresh.sent("queued on the old host") === 1 &&
          JSON.stringify((await phoneClient.call("threads.get", { id: queuedThread.id })).entries).includes("ok: queued on the old host"),
        30_000,
      );
      const refreshed = await phoneClient.call("threads.get", { id: queuedThread.id });
      expect(refreshed.state.queued).toEqual([]);
      expect(refreshed.entries).toContainEqual({ User: "queued on the old host" });
      expect(refreshed.entries).toContainEqual({ Agent: "ok: queued on the old host" });

      // Work goes on with the token paired on the old host.
      const made = await phoneClient.create(fresh.work, { prompt: "made on the new host" });
      await phoneClient.replied(made.id, "ok: made on the new host");
      expect(await phoneClient.call("threads.rename", { id: made.id, title: "Renamed on new" })).toBeNull();
      expect(await phoneClient.call("settings.set", { path: "client.theme", value: "dawn" })).toBeNull();
      const addedPhone = await fresh.pair("new phone");
      expect(addedPhone.token).toMatch(/^[0-9a-f]{64}$/);
      await phoneClient.close();
      await fresh.stop();

      // The old host opens the folder the new host has written to, without a migration complaint.
      const back = await InteropHost.start("old", { folders: old.folders, name: "old-again" });
      const backClient = await back.connect({ clientKind: "mobile", clientId: "old-phone-client", deviceName: "old phone" }, phone.token);
      expect(back.output).not.toMatch(/newer m4code|Refusing to open|Migration .* failed/);
      expect(backClient.welcome.host.environmentId).toBe(envId);
      const backThreads = (await backClient.call("threads.get", { id: made.id })).summary;
      expect(backThreads).toMatchObject({ id: made.id, title: "Renamed on new" });
      expect((await backClient.call("threads.get", { id: made.id })).entries).toContainEqual({ Agent: "ok: made on the new host" });
      expect((await backClient.call("threads.get", { id: thread.id })).entries).toContainEqual({ Agent: "ok: from the old host" });
      expect((await backClient.call("settings.get")).client?.theme).toBe("dawn");
      const backDevices = await backClient.call("devices.list");
      expect(backDevices.map((d: Json) => d.name)).toEqual(expect.arrayContaining(["old phone", "old tablet", "new phone"]));
      // The tablet token from the old host still works, too, and the old host can still work in the folder.
      const tabletClient = await back.connect({ clientKind: "browser", clientId: "old-tablet-client", deviceName: "old tablet" }, tablet.token);
      await tabletClient.call("threads.get", { id: made.id });
      await tabletClient.say(made.id, "after the round trip");
      await tabletClient.close();
      await backClient.close();
      await back.stop();
    },
    180_000,
  );
});
