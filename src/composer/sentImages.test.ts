import { beforeEach, expect, it } from "vite-plus/test";

import { imagesOf, rememberSentImages, sentImage } from "./sentImages";

beforeEach(() => window.localStorage.clear());

const message = (id: string) => ({ type: "doc", content: [{ type: "attachmentRef", attrs: { id, index: 1, name: "image.png", preview: "" } }] });

it("keeps two messages' pictures apart when both are image 1", () => {
  rememberSentImages("t", message("first"));
  rememberSentImages("t", message("second"));
  const text = "[image 1: image.png]";
  expect(sentImage("t", 1, "image.png", imagesOf(text, ["first"]))?.id).toBe("first");
  expect(sentImage("t", 1, "image.png", imagesOf(text, ["second"]))?.id).toBe("second");
  // Before the host has answered, the message is the one just sent.
  expect(sentImage("t", 1, "image.png", null)?.id).toBe("second");
});

it("counts the files between a message's pictures", () => {
  const images = imagesOf("[image 1: a.png] and [file: notes.pdf] then [image 2: b.png]", ["a", "pdf", "b"]);
  expect([...images]).toEqual([["1:a.png", "a"], ["2:b.png", "b"]]);
});
