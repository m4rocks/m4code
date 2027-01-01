// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";

import { PermissionChip } from "./PermissionChip";

afterEach(cleanup);

const open = (props: Partial<Parameters<typeof PermissionChip>[0]>) => {
  const onProjectOnly = vi.fn();
  const view = render(<PermissionChip value="auto" onPick={vi.fn()} onProjectOnly={onProjectOnly} {...props} />);
  fireEvent.keyDown(screen.getByRole("button", { name: "Permission mode" }), { key: "Enter" });
  return { onProjectOnly, view };
};
const row = () => screen.queryByRole("menuitemcheckbox", { name: /Only write in this project/ });

it("switches writing outside the project off and on, and stays open", () => {
  const { onProjectOnly, view } = open({ projectOnly: false });
  expect(row()?.getAttribute("aria-checked")).toBe("false");
  fireEvent.click(row()!);
  expect(onProjectOnly).toHaveBeenLastCalledWith(true);
  view.rerender(<PermissionChip value="auto" onPick={vi.fn()} projectOnly onProjectOnly={onProjectOnly} />);
  expect(row()?.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(row()!);
  expect(onProjectOnly).toHaveBeenLastCalledWith(false);
});

it("is not offered where the host can't do it", () => {
  open({});
  expect(row()).toBeNull();
});

it("has nothing to hold in read-only", () => {
  const { onProjectOnly } = open({ value: "read-only", projectOnly: true });
  fireEvent.click(row()!);
  expect(onProjectOnly).not.toHaveBeenCalled();
  expect(row()?.textContent).toContain("Read-only already changes nothing");
});
