import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { RepoSkillInfo } from "@/protocol/RepoSkillInfo";
import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";
import { useAppStore } from "@/runtime/store";

import { SkillsSection } from "./SkillsSection";

const host = vi.hoisted(() => ({
  skills: vi.fn<() => Promise<SkillInfo[]>>(async () => []),
  repoSkills: vi.fn<() => Promise<RepoSkillInfo[]>>(async () => []),
  skillsCatalog: vi.fn<() => Promise<SkillCatalogEntry[]>>(async () => []),
  toggleSkill: vi.fn(async () => null),
  installSkill: vi.fn(),
  installSkillRepo: vi.fn(),
  updateSkills: vi.fn(async () => ({ updated: 1, failures: [] })),
  uninstallSkill: vi.fn(async () => null),
}));

vi.mock("@/runtime/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/runtime/api")>();
  return { ...actual, api: { ...actual.api, ...host } };
});

function renderSkills() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <SkillsSection />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useAppStore.setState({ projects: [] });
  host.skills.mockResolvedValue([]);
  host.repoSkills.mockResolvedValue([]);
  host.skillsCatalog.mockResolvedValue([]);
  host.toggleSkill.mockResolvedValue(null);
  host.updateSkills.mockResolvedValue({ updated: 1, failures: [] });
  host.uninstallSkill.mockResolvedValue(null);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SkillsSection", () => {
  it("groups installed skills by source, toggles, updates, and removes them", async () => {
    host.skills.mockResolvedValue([
      {
        name: "work",
        source: "m4rocks/m4skills",
        skillId: "work",
        description: "Work end to end",
        path: "/data/skills/work",
        enabled: true,
        globalEnabled: true,
      },
    ]);
    renderSkills();

    expect(await screen.findByText("m4rocks/m4skills")).toBeTruthy();
    expect(screen.getByText("work")).toBeTruthy();

    // Collapsed by default: description and row actions stay hidden until expanded.
    expect(screen.queryByText("Work end to end")).toBeNull();
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();

    // Toggling the switch does not expand the row.
    fireEvent.click(screen.getByRole("switch", { name: "Turn off work" }));
    expect(host.toggleSkill).toHaveBeenCalledWith("work", false, undefined);
    expect(screen.queryByText("Work end to end")).toBeNull();

    // Expand the row to reveal the description and actions, then collapse again.
    fireEvent.click(screen.getByRole("button", { name: "Show details for work" }));
    expect(screen.getByText("Work end to end")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Hide details for work" }));
    expect(screen.queryByText("Work end to end")).toBeNull();

    // Re-expand to run Update and Remove.
    fireEvent.click(screen.getByRole("button", { name: "Show details for work" }));
    expect(screen.getByText("Work end to end")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(host.updateSkills).toHaveBeenCalledWith(["work"]);

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "Remove" })).not.toHaveProperty("disabled", true);
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(host.uninstallSkill).not.toHaveBeenCalled();
    expect(screen.getByText("Remove work?")).toBeTruthy();
    const removeButtons = screen.getAllByRole("button", { name: "Remove" });
    fireEvent.click(removeButtons[removeButtons.length - 1]!);
    expect(host.uninstallSkill).toHaveBeenCalledWith("work");
  });

  it("browses skills.sh, searches an owner/repo, and installs skills or whole repos", async () => {
    const entry: SkillCatalogEntry = {
      source: "m4rocks/m4skills",
      skillId: "work",
      name: "work",
      installs: 1200,
      isOfficial: true,
    };
    host.skillsCatalog.mockResolvedValue([entry]);
    host.installSkill.mockResolvedValue({
      name: "work",
      source: "m4rocks/m4skills",
      skillId: "work",
      description: "Work end to end",
      path: "/data/skills/work",
      enabled: true,
      globalEnabled: true,
    });
    host.installSkillRepo.mockResolvedValue([]);

    renderSkills();
    fireEvent.click(await screen.findByRole("button", { name: "Browse skills.sh" }));

    expect(await screen.findByText("Popular on skills.sh")).toBeTruthy();
    expect(screen.getByText("m4rocks/m4skills · 1.2k installs · Official")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(host.installSkill).toHaveBeenCalledWith(entry, undefined);

    const search = screen.getByLabelText("Search skills.sh or GitHub owner/repo");
    fireEvent.change(search, { target: { value: "m4rocks/m4skills" } });
    fireEvent.submit(search.closest("form")!);

    expect(await screen.findByRole("button", { name: "Install repository" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Install repository" }));
    expect(host.installSkillRepo).toHaveBeenCalledWith("m4rocks/m4skills", undefined);
  });

  it("keeps repository skill descriptions collapsed and omits disclosure when empty", async () => {
    useAppStore.setState({
      projects: [{ id: "p1", name: "demo", path: "/demo", branch: null, remote: null, trusted: true, addedAt: 0 }],
    });
    host.skills.mockResolvedValue([
      {
        name: "work",
        source: "m4rocks/m4skills",
        skillId: "work",
        description: "Work end to end",
        path: "/data/skills/work",
        enabled: true,
        globalEnabled: true,
      },
    ]);
    host.repoSkills.mockResolvedValue([
      { name: "verify-app", folder: ".agents/skills", description: "Long repo verification guide" },
      { name: "bare-skill", folder: ".claude/skills", description: "" },
    ]);
    renderSkills();

    expect(await screen.findByText("work")).toBeTruthy();
    fireEvent.click(screen.getByRole("combobox", { name: "Skill scope" }));
    fireEvent.click(await screen.findByRole("option", { name: "Project · demo" }));

    expect(await screen.findByText("verify-app")).toBeTruthy();
    expect(screen.getByText("· Enabled globally")).toBeTruthy();
    expect(screen.getByText("· .agents/skills")).toBeTruthy();
    expect(screen.getByText("· .claude/skills")).toBeTruthy();
    expect(screen.queryByText("Long repo verification guide")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show details for bare-skill (.claude/skills)" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Show details for verify-app (.agents/skills)" }));
    expect(screen.getByText("Long repo verification guide")).toBeTruthy();
  });
});
