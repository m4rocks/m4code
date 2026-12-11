import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { SkillCatalogEntry } from "@/protocol/SkillCatalogEntry";
import type { SkillInfo } from "@/protocol/SkillInfo";
import { useAppStore } from "@/runtime/store";

import { SkillsSection } from "./SkillsSection";

const host = vi.hoisted(() => ({
  skills: vi.fn<() => Promise<SkillInfo[]>>(async () => []),
  repoSkills: vi.fn(async () => []),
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

    fireEvent.click(screen.getByRole("switch", { name: "Turn off work" }));
    expect(host.toggleSkill).toHaveBeenCalledWith("work", false, undefined);

    fireEvent.click(screen.getByRole("button", { name: "Update" }));
    expect(host.updateSkills).toHaveBeenCalledWith(["work"]);

    await vi.waitFor(() => {
      expect(screen.getByRole("button", { name: "Remove" })).not.toHaveProperty("disabled", true);
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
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
});
