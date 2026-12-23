import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { Picker } from "./Picker";

afterEach(() => cleanup());

const options = ["ana", "bo"].map((value) => ({ value, label: value }));

function draw(selected: string[], onCommit: (values: string[]) => void) {
  return <Picker label="People" options={options} selected={selected} onCommit={onCommit}><button type="button">Open</button></Picker>;
}

it("hands over what was ticked once it closes", async () => {
  const onCommit = vi.fn();
  render(draw(["ana"], onCommit));
  fireEvent.click(screen.getByText("Open"));
  fireEvent.click(await screen.findByRole("option", { name: /bo/ }));
  expect(onCommit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Open"));
  expect(onCommit).toHaveBeenCalledExactlyOnceWith(["ana", "bo"]);
});

it("changes nothing when the selection arrived while it was open and nothing was ticked", async () => {
  const onCommit = vi.fn();
  const { rerender } = render(draw([], onCommit));
  fireEvent.click(screen.getByText("Open"));
  await screen.findByRole("option", { name: /bo/ });
  rerender(draw(["ana"], onCommit));
  fireEvent.click(screen.getByText("Open"));
  expect(onCommit).not.toHaveBeenCalled();
});
