import { expect, it } from "vite-plus/test";

import { linkKey, mainLinks } from "./ComponentGraph";
import type { Level } from "./components";

it("draws the heavy links at rest, and the heaviest of a component that has only light ones", () => {
  const link = (from: string, to: string, count: number) => ({ from, to, imports: Array.from({ length: count }) });
  const level = {
    nodes: ["a", "b", "c"].map((key) => ({ key })),
    links: [link("a", "b", 100), link("b", "a", 4), link("c", "a", 1), link("c", "b", 3)],
  } as unknown as Level;
  expect([...mainLinks(level)].sort()).toEqual([linkKey({ from: "a", to: "b" }), linkKey({ from: "c", to: "b" })].sort());
});
