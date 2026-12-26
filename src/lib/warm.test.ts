import { afterEach, expect, it, vi } from "vite-plus/test";

import { lazyWarm, warming, warmParts } from "./warm";

const Part = () => null;

afterEach(() => vi.unstubAllGlobals());

it("fetches nothing on a connection that saves data or while offline, then every part once, past one that fails", async () => {
  const during: boolean[] = [];
  const broken = vi.fn(() => {
    during.push(warming());
    return Promise.reject<typeof Part>(new Error("offline"));
  });
  const works = vi.fn(() => Promise.resolve(Part));
  lazyWarm(broken);
  lazyWarm(works);

  vi.stubGlobal("navigator", { onLine: true, connection: { saveData: true } });
  await warmParts(0);
  vi.stubGlobal("navigator", { onLine: true, connection: { effectiveType: "slow-2g" } });
  await warmParts(0);
  vi.stubGlobal("navigator", { onLine: false });
  await warmParts(0);
  expect(broken).not.toHaveBeenCalled();

  vi.stubGlobal("navigator", { onLine: true });
  await warmParts(0);
  await warmParts(0);
  expect(broken).toHaveBeenCalledTimes(1);
  expect(works).toHaveBeenCalledTimes(1);
  // The page reloads itself when a part someone opened fails to load, and must not for one of these.
  expect(during).toEqual([true]);
  expect(warming()).toBe(false);
});

it("on a slow link waits before fetching, so what is on screen has the link to itself", async () => {
  vi.useFakeTimers();
  const load = vi.fn(() => Promise.resolve(Part));
  lazyWarm(load);
  vi.stubGlobal("navigator", { onLine: true });
  const done = warmParts(501);
  await vi.advanceTimersByTimeAsync(14_999);
  expect(load).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  await done;
  expect(load).toHaveBeenCalledTimes(1);
  vi.useRealTimers();
});
