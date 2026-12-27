import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Project } from "@/protocol/Project";

import { ProjectChip } from "./ProjectChip";

vi.mock("@/runtime/api", () => ({
  api: {
    addProject: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("@/runtime/store", () => ({
  useAppStore: (selector: (state: unknown) => unknown) =>
    selector({
      environments: {},
      primaryHostId: "local",
    }),
}));

vi.mock("@/platform/usePlatform", () => ({
  usePlatform: () => ({ kind: "desktop", pickFolder: null }),
}));

vi.mock("@/components/AddProjectDialog", () => ({
  AddProjectDialog: () => null,
}));

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    name: "m4code",
    path: "/Users/dev/m4code",
    branch: "main",
    remote: null,
    trusted: true,
    addedAt: 0,
    ...overrides,
  };
}

const alpha = project({ id: "a", name: "Alpha", path: "/Users/dev/alpha" });
const beta = project({ id: "b", name: "Beta", path: "/Users/dev/beta" });

afterEach(cleanup);

describe("ProjectChip — idle (busy=false)", () => {
  it("opens the menu and picks a project", () => {
    const onPick = vi.fn();
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked={false}
        busy={false}
        offerNone={false}
        onPick={onPick}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Project: Alpha" }));
    const option = screen.getByRole("option", { name: /Beta/ });
    expect(option.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(option);
    expect(onPick).toHaveBeenCalledWith("b");
  });

  it("shows project paths as row details", () => {
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked={false}
        busy={false}
        offerNone={false}
        onPick={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Project: Alpha" }));
    expect(screen.getByText("/Users/dev/alpha")).toBeTruthy();
    expect(screen.getByText("/Users/dev/beta")).toBeTruthy();
  });
});

describe("ProjectChip — busy (session is working)", () => {
  it("keeps the chip clickable and opens the menu", () => {
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked={false}
        busy
        offerNone={false}
        onPick={vi.fn()}
      />,
    );
    const chip = screen.getByRole("button", { name: "Project: Alpha" });
    expect(chip.getAttribute("aria-disabled")).not.toBe("true");
    fireEvent.click(chip);
    expect(screen.getByRole("option", { name: /Beta/ })).toBeTruthy();
  });

  it("disables all project rows with 'Session is working' as the detail", () => {
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked={false}
        busy
        offerNone={false}
        onPick={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Project: Alpha" }));
    const alphaOption = screen.getByRole("option", { name: /Alpha/ });
    const betaOption = screen.getByRole("option", { name: /Beta/ });
    expect(alphaOption.getAttribute("aria-disabled")).toBe("true");
    expect(betaOption.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getAllByText("Session is working").length).toBe(2);
  });

  it("does not call onPick when a disabled row is clicked", () => {
    const onPick = vi.fn();
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked={false}
        busy
        offerNone={false}
        onPick={onPick}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Project: Alpha" }));
    fireEvent.click(screen.getByRole("option", { name: /Beta/ }));
    expect(onPick).not.toHaveBeenCalled();
  });

  it("keeps 'Add project…' enabled in the footer", () => {
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked={false}
        busy
        offerNone={false}
        onPick={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Project: Alpha" }));
    const addAction = screen.getByRole("button", { name: /Add project/ });
    expect(addAction.getAttribute("aria-disabled")).not.toBe("true");
  });
});

describe("ProjectChip — locked", () => {
  it("renders a static non-interactive chip", () => {
    render(
      <ProjectChip
        projects={[alpha, beta]}
        value="a"
        hostId="local"
        locked
        busy={false}
        offerNone={false}
        onPick={vi.fn()}
      />,
    );
    expect(screen.getByLabelText("Project: Alpha")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Project: Alpha" })).toBeNull();
  });
});
