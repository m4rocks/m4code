// Completion review, end to end: a real host, the fake agent as both the session's agent and the reviewer.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, test } from "vite-plus/test";

import type { Client, Json } from "./lib/client.ts";
import { HOST } from "./lib/env.ts";
import { git, Host } from "./lib/host.ts";

let host: Host;
let client: Client;
beforeAll(async () => {
  host = await Host.start();
  client = await host.connect();
});

const create = async () => (await client.create(host.work, { permission: "auto" })).id as string;
const notices = (id: string): Json[] => (client.entries[id] ?? []).flatMap((entry) => (entry?.Notice?.event?.kind === "Review" ? [entry.Notice] : []));
/** Once the session rests with a review's outcome written. */
const outcome = (id: string, words: RegExp) =>
  client.until(`the review's outcome ${words}`, () => client.status(id) === "idle" && notices(id).find((notice) => words.test(notice.text)), 60_000);
/** Each request writes `feature.ts` anew, so it starts from a tree without one. */
const clean = () => git(host.work, "clean", "-qfd");

// The Rust host has none.
describe.skipIf(HOST !== "node")("completion review", () => {
  test("is off until the setting asks for it", async () => {
    clean();
    const id = await create();
    await client.say(id, "build-feature", "Built the feature.");
    expect(notices(id)).toEqual([]);
  });

  test("approves, sends changes back once, or says it could not, without touching the index", async () => {
    await client.call("settings.set", { path: "review_model", value: null });
    writeFileSync(join(host.work, "staged.txt"), "staged by the user\n");
    git(host.work, "add", "staged.txt");
    const index = () => readFileSync(join(host.work, ".git", "index"));
    const before = index();
    const ran = async (text: string, words: RegExp) => {
      git(host.work, "clean", "-qfd", "-e", "staged.txt");
      const id = await create();
      await client.send(id, text);
      return { id, notice: await outcome(id, words) };
    };

    const approved = await ran("build-feature", /: approved\.$/);
    expect(approved.notice.threadId).toEqual(expect.any(String));

    const changes = await ran("build-feature [review:changes]", /changes requested, 1 fix\. Sent to the agent; its fixes are not reviewed again\./);
    expect(changes.notice.text).toContain("Guard the empty list");
    const after = client.entries[changes.id]!;
    expect(after.flatMap((entry) => entry.User ?? [])).toEqual(["build-feature [review:changes]"]);
    // The agent heard it once, and answered: the fake agent echoes what it was told.
    expect(after.filter((entry) => entry.Agent?.includes("Completion review. A senior staff engineer"))).toHaveLength(1);
    expect(notices(changes.id)).toHaveLength(1);

    await ran("build-feature [review:unclear]", /is incomplete: the reviewer's answer did not start with a verdict\./);
    expect(index().equals(before)).toBe(true);
  });
});
