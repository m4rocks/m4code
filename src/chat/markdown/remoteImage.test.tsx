import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vite-plus/test";

import { ChatMarkdown } from "./ChatMarkdown";

afterEach(cleanup);

it("asks nothing of a web image's site until the reader wants to see it", async () => {
  const { container, rerender } = render(<ChatMarkdown text="![chart](https://img.example/a.png?secret=1)" />);
  const show = await screen.findByRole("button", { name: "Show image “chart” from img.example" });
  expect(container.querySelector("img")).toBeNull();
  fireEvent.click(show);
  expect(container.querySelector("img")?.getAttribute("src")).toBe("https://img.example/a.png?secret=1");
  // The same spot in a reply still being written can turn into another image, which is another question.
  rerender(<ChatMarkdown text="![chart](https://other.example/b.png)" />);
  await screen.findByRole("button", { name: "Show image “chart” from other.example" });
  expect(container.querySelector("img")).toBeNull();
});
