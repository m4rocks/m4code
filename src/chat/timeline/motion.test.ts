import { expect, it } from "vite-plus/test";

import { leavingCard } from "./motion";

it("leaves what was typed out of the picture of a card that closes", () => {
  const card = document.createElement("div");
  card.innerHTML = "<p>Password</p><input value='hunter2'>";
  card.querySelector("input")!.value = "hunter2";
  const { look } = leavingCard("a", card);
  expect(look.textContent).toBe("Password");
  expect(look.querySelector("input")!.value).toBe("");
  expect(look.outerHTML).not.toContain("hunter2");
  expect(card.querySelector("input")!.value).toBe("hunter2");
});
