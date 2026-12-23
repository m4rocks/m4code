import { expect, it } from "vite-plus/test";

import { takesTyping } from "./typing";

it("knows a field, and Monaco's own element, which does not say it is one", () => {
  document.body.innerHTML = '<input id="i"><div class="monaco-editor"><div id="m"></div></div><button id="b"></button>';
  const at = (id: string) => takesTyping(document.getElementById(id));
  expect([at("i"), at("m"), at("b"), takesTyping(null), takesTyping(window)]).toEqual([true, true, false, false, false]);
});
