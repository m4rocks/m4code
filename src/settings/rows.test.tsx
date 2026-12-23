import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { TextRow } from "./rows";

afterEach(cleanup);

it("does not bring back typed text when its setting returns to the value it was typed against", () => {
  const onCommit = vi.fn();
  const row = (value: string) => <TextRow label="Shell" description="" placeholder="" value={value} onCommit={onCommit} />;
  const { rerender } = render(row(""));
  const input = screen.getByRole<HTMLInputElement>("textbox");
  fireEvent.change(input, { target: { value: "/bin/fish" } });
  fireEvent.blur(input);
  expect(onCommit).toHaveBeenCalledWith("/bin/fish");
  expect(input.value).toBe("/bin/fish");
  rerender(row("/bin/fish"));
  rerender(row(""));
  expect(input.value).toBe("");
});
