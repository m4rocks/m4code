import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { Platform } from "@/platform";
import { PlatformProvider } from "@/platform/usePlatform";
import type { Project } from "@/protocol/Project";
import { useAppStore } from "@/runtime/store";

import { ProjectMenu } from "./ProjectMenu";

const addProject = vi.fn();
const browse = vi.fn();

vi.mock("@/runtime/api", () => ({
  api: {
    addProject: (...args: unknown[]) => addProject(...args),
    browse: (...args: unknown[]) => browse(...args),
  },
}));

const PROJECTS: Project[] = [
  { id: "p1", name: "alpha", path: "/work/alpha", branch: "main", remote: null, trusted: true, addedAt: 1 },
  { id: "p2", name: "beta", path: "/work/beta", branch: "main", remote: null, trusted: true, addedAt: 2 },
];

beforeEach(() => {
  addProject.mockReset();
  browse.mockReset();
  useAppStore.setState({ environments: {}, primaryHostId: null });
});

afterEach(() => {
  cleanup();
});

describe("ProjectMenu", () => {
  it("lists projects, supports an all option, and picks a project", () => {
    const onPick = vi.fn();
    render(
      <ProjectMenu projects={PROJECTS} value="p1" allLabel="All projects" onPick={onPick}>
        <button type="button">Open projects</button>
      </ProjectMenu>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open projects" }));

    expect(screen.getByPlaceholderText("Search projects")).toBeTruthy();
    expect(screen.getByText("All projects")).toBeTruthy();
    expect(screen.getByText("alpha")).toBeTruthy();
    expect(screen.getByText("/work/beta")).toBeTruthy();

    fireEvent.click(screen.getByText("beta"));
    expect(onPick).toHaveBeenCalledWith("p2");

    fireEvent.click(screen.getByRole("button", { name: "Open projects" }));
    fireEvent.click(screen.getByText("All projects"));
    expect(onPick).toHaveBeenCalledWith(null);
  });

  it("adds a project via the native folder picker on desktop and notifies onAdded", async () => {
    const created: Project = {
      id: "p3",
      name: "gamma",
      path: "/work/gamma",
      branch: "main",
      remote: null,
      trusted: true,
      addedAt: 3,
    };
    addProject.mockResolvedValue(created);
    const pickFolder = vi.fn().mockResolvedValue("/work/gamma");
    const platform = {
      kind: "desktop",
      platformName: "windows",
      pickFolder,
    } as unknown as Platform;
    const onAdded = vi.fn();

    render(
      <PlatformProvider platform={platform}>
        <ProjectMenu projects={PROJECTS} value="p1" onPick={vi.fn()} onAdded={onAdded}>
          <button type="button">Open projects</button>
        </ProjectMenu>
      </PlatformProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open projects" }));
    fireEvent.click(screen.getByRole("button", { name: "Add project…" }));

    await waitFor(() => {
      expect(pickFolder).toHaveBeenCalledTimes(1);
      expect(addProject).toHaveBeenCalledWith("/work/gamma", null);
      expect(onAdded).toHaveBeenCalledWith(created);
    });
  });

  it("opens the folder browser dialog when adding a project without a native picker", async () => {
    browse.mockResolvedValue({ path: "/home/user", parent: "/home", entries: [] });
    const platform = {
      kind: "browser",
      platformName: "linux",
    } as unknown as Platform;

    render(
      <PlatformProvider platform={platform}>
        <ProjectMenu projects={PROJECTS} value="p1" onPick={vi.fn()}>
          <button type="button">Open projects</button>
        </ProjectMenu>
      </PlatformProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open projects" }));
    fireEvent.click(screen.getByRole("button", { name: "Add project…" }));

    expect(await screen.findByRole("heading", { name: "Add a project" })).toBeTruthy();
  });
});
