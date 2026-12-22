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
  await warmParts();
  vi.stubGlobal("navigator", { onLine: true, connection: { effectiveType: "slow-2g" } });
  await warmParts();
  vi.stubGlobal("navigator", { onLine: false });
  await warmParts();
  expect(broken).not.toHaveBeenCalled();

  vi.stubGlobal("navigator", { onLine: true });
  await warmParts();
  await warmParts();
  expect(broken).toHaveBeenCalledTimes(1);
  expect(works).toHaveBeenCalledTimes(1);
  // The page reloads itself when a part someone opened fails to load, and must not for one of these.
  expect(during).toEqual([true]);
  expect(warming()).toBe(false);
});
