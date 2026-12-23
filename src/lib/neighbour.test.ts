import { expect, it } from "vite-plus/test";

import { neighbourOf } from "./neighbour";

it("takes the next one, else the nearest before, else nothing", () => {
  expect(neighbourOf(["a", "b", "c"], "b")).toBe("c");
  expect(neighbourOf(["a", "b", "c"], "c")).toBe("b");
  expect(neighbourOf(["a"], "a")).toBeNull();
  // Closed together with its neighbours.
  expect(neighbourOf(["a", "b", "c", "d"], "b", (id) => id === "d" || id === "a")).toBe("d");
  expect(neighbourOf(["a", "b", "c", "d"], "c", (id) => id === "a" || id === "b")).toBe("b");
});
