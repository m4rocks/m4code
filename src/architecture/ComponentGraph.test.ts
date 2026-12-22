import { expect, it } from "vite-plus/test";

import { linkKey, mainLinks } from "./ComponentGraph";
import type { Level } from "./components";

it("draws each component's heaviest link at rest, and none twice", () => {
  const link = (from: string, to: string, count: number) => ({ from, to, imports: Array.from({ length: count }) });
  const level = {
    nodes: ["a", "b", "c"].map((key) => ({ key })),
    links: [link("a", "b", 100), link("b", "a", 90), link("c", "a", 1), link("c", "b", 3)],
  } as unknown as Level;
  expect([...mainLinks(level)].sort()).toEqual([linkKey({ from: "a", to: "b" }), linkKey({ from: "c", to: "b" })].sort());
});
