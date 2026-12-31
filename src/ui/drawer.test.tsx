import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { NARROW_QUERY } from "@/hooks/useMediaQuery";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/ui/alert-dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/ui/dialog";
import { Drawer, DrawerContent } from "@/ui/drawer";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/ui/select";

function mockNarrow(matches: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === NARROW_QUERY ? matches : false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
}

beforeEach(() => {
  mockNarrow(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("mobile drawer overlays", () => {
  it("renders DropdownMenu as a bottom drawer and closes on item selection", () => {
    const onSelect = vi.fn();
    render(
      <DropdownMenu>
        <DropdownMenuTrigger>Open menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem onSelect={onSelect}>Auto</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    fireEvent.click(screen.getByText("Open menu"));
    expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Auto" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
  });

  it("opens ContextMenu as a bottom drawer on contextmenu", () => {
    const onSelect = vi.fn();
    render(
      <ContextMenu>
        <ContextMenuTrigger>Row target</ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem onSelect={onSelect}>Rename</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>,
    );

    fireEvent.contextMenu(screen.getByText("Row target"));
    expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("renders Popover as a bottom drawer", () => {
    render(
      <Popover>
        <PopoverTrigger>Pick model</PopoverTrigger>
        <PopoverContent>Model list</PopoverContent>
      </Popover>,
    );

    fireEvent.click(screen.getByText("Pick model"));
    expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull();
    expect(screen.getByText("Model list")).not.toBeNull();
  });

  it("renders Select value before opening and picks from a bottom drawer", () => {
    const onValueChange = vi.fn();
    render(
      <Select value="dark" onValueChange={onValueChange}>
        <SelectTrigger aria-label="Theme">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="dark">Dark</SelectItem>
          <SelectItem value="light">Light</SelectItem>
        </SelectContent>
      </Select>,
    );

    expect(screen.getByRole("combobox", { name: "Theme" }).textContent).toContain("Dark");
    fireEvent.click(screen.getByRole("combobox", { name: "Theme" }));
    expect(document.querySelector('[data-slot="drawer-content"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("option", { name: "Light" }));
    expect(onValueChange).toHaveBeenCalledWith("light");
    expect(document.querySelector('[data-slot="drawer-content"]')).toBeNull();
  });

  it("disables options in an open drawer when the Select becomes disabled", () => {
    const onValueChange = vi.fn();
    const select = (disabled: boolean) => (
      <Select value="dark" onValueChange={onValueChange} disabled={disabled}>
        <SelectTrigger aria-label="Theme">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="dark">Dark</SelectItem>
          <SelectItem value="light">Light</SelectItem>
        </SelectContent>
      </Select>
    );
    const { rerender } = render(select(false));

    fireEvent.click(screen.getByRole("combobox", { name: "Theme" }));
    expect(screen.getByRole("option", { name: "Light" })).not.toHaveProperty("disabled", true);
    rerender(select(true));
    const light = screen.getByRole("option", { name: "Light" });
    expect(light).toHaveProperty("disabled", true);
    fireEvent.click(light);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("propagates disabled to desktop select options while the menu is open", async () => {
    mockNarrow(false);
    const onValueChange = vi.fn();
    const select = (disabled: boolean) => (
      <Select value="dark" onValueChange={onValueChange} disabled={disabled}>
        <SelectTrigger aria-label="Theme">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="dark">Dark</SelectItem>
          <SelectItem value="light">Light</SelectItem>
        </SelectContent>
      </Select>
    );
    const { rerender } = render(select(false));

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Theme" }), { key: "ArrowDown" });
    expect((await screen.findByRole("option", { name: "Light" })).getAttribute("aria-disabled")).not.toBe("true");

    rerender(select(true));
    const light = screen.getByRole("option", { name: "Light" });
    expect(light.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(light);
    expect(onValueChange).not.toHaveBeenCalled();
  });

  it("stops the closed animation before a swiped drawer dismisses", () => {
    vi.useFakeTimers();
    try {
      const onOpenChange = vi.fn();
      render(
        <Drawer open onOpenChange={onOpenChange}>
          <DrawerContent title="Options"><button type="button">Choice</button></DrawerContent>
        </Drawer>,
      );
      const content = document.querySelector<HTMLElement>('[data-slot="drawer-content"]')!;
      const handle = content.querySelector<HTMLElement>('[data-slot="drawer-handle"]')!;
      const captured = new Set<number>();
      Object.assign(handle, {
        setPointerCapture: (id: number) => captured.add(id),
        hasPointerCapture: (id: number) => captured.has(id),
        releasePointerCapture: (id: number) => captured.delete(id),
      });

      fireEvent.pointerDown(handle, { button: 0, pointerId: 1, pointerType: "touch", clientY: 0 });
      fireEvent.pointerUp(handle, { button: 0, pointerId: 1, pointerType: "touch", clientY: 120 });
      vi.advanceTimersByTime(220);

      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(content.style.animation).toBe("none");
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders Dialog and AlertDialog as bottom drawers unless opted out", () => {
    const { rerender } = render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Edit</DialogTitle>
          <DialogDescription>Details</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    expect(document.querySelector('[data-slot="dialog-content"][data-drawer="true"]')).not.toBeNull();

    rerender(
      <Dialog open>
        <DialogContent mobileDrawer={false}>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Full screen</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    expect(document.querySelector('[data-slot="dialog-content"][data-drawer="true"]')).toBeNull();

    rerender(
      <AlertDialog open>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete?</AlertDialogTitle>
            <AlertDialogDescription>Cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction>Delete</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>,
    );
    expect(document.querySelector('[data-slot="alert-dialog-content"][data-drawer="true"]')).not.toBeNull();
  });
});
