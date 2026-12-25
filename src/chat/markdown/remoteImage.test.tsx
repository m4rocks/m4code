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

it("asks before a web image in generated UI too, and never loads an avatar's", async () => {
  const spec = {
    root: "s",
    elements: {
      s: { type: "Stack", props: {}, children: ["i", "a"] },
      i: { type: "Image", props: { src: "https://ui.example/a.png?d=secret", alt: "plot" } },
      a: { type: "Avatar", props: { src: "https://ui.example/me.png?d=secret", name: "Ada Lovelace" } },
    },
  };
  const { container } = render(<ChatMarkdown text={`\`\`\`json-render\n${JSON.stringify(spec)}\n\`\`\``} />);
  // The generated UI loads on first use, which can take longer than the default second on a busy machine.
  await screen.findByRole("button", { name: "Show image “plot” from ui.example" }, { timeout: 10_000 });
  expect(await screen.findByText("AL")).toBeTruthy();
  expect(container.querySelector("img")).toBeNull();
});
