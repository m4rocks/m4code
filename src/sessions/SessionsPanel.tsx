import { Check, ChevronDown, FolderOpen, Monitor, Plus, Search, Settings2 } from "lucide-react";
import { useMemo, useState } from "react";

import { DeviceIcon } from "@/components/DeviceIcon";
import { ProjectMenu } from "@/components/ProjectMenu";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import { useAppStore } from "@/runtime/store";
import { SessionList } from "@/sessions/SessionList";
import { startNewSession } from "@/sessions/newSession";
import { runCommand } from "@/shell/commands/registry";
import { Button } from "@/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/ui/input-group";

import { UsageFooter } from "./UsageFooter";

/**
 * The sessions panel: project filter, optional device filter when multiple devices are connected, Settings, search,
 * "New session", the unified session list across every connected device, and usage limits at the foot.
 */
export function SessionsPanel({ onOpenSession }: { onOpenSession?: () => void } = {}) {
  const [filter, setFilter] = useState("");
  const projects = useAppStore((state) => state.projects);
  const projectHosts = useAppStore((state) => state.projectHosts);
  const primaryHostId = useAppStore((state) => state.primaryHostId);
  // Subscribe only to device identity fields so streaming threads or usage updates don't re-render the panel chrome.
  const envSignature = useAppStore((state) => {
    const list = Object.values(state.environments);
    if (list.length === 0) return "";
    return list.map((env) => `${env.id}\u0000${env.name}\u0000${env.isLocal ? "1" : "0"}`).join("\u0001");
  });
  const [projectId, setProjectId] = useState<string | null>(null);
  const [deviceId, setDeviceId] = useState<string | null>(null);

  const orderedEnvs = useMemo(() => {
    if (envSignature === "") return [];
    return envSignature
      .split("\u0001")
      .map((part) => {
        const [id = "", name = "", isLocal = "0"] = part.split("\u0000");
        return { id, name, isLocal: isLocal === "1" };
      })
      .sort((a, b) => Number(b.isLocal) - Number(a.isLocal) || a.name.localeCompare(b.name));
  }, [envSignature]);
  const envById = useMemo(() => new Map(orderedEnvs.map((env) => [env.id, env])), [orderedEnvs]);
  const multiDevice = orderedEnvs.length > 1;
  const activeDeviceFilter = deviceId !== null && envById.has(deviceId) ? deviceId : null;
  const visibleProjects = useMemo(
    () =>
      activeDeviceFilter === null
        ? projects
        : projects.filter((project) => projectHosts[project.id] === activeDeviceFilter),
    [projects, projectHosts, activeDeviceFilter],
  );
  const deviceNames = useMemo(() => {
    if (!multiDevice || activeDeviceFilter !== null) return undefined;
    const names: Record<string, string> = {};
    for (const project of visibleProjects) {
      const hostId = projectHosts[project.id];
      const owner = hostId ? envById.get(hostId) : undefined;
      if (owner) names[project.id] = owner.name;
    }
    return names;
  }, [multiDevice, activeDeviceFilter, visibleProjects, projectHosts, envById]);
  const chosen = visibleProjects.find((project) => project.id === projectId) ?? null;
  const projectName = chosen?.name ?? "All projects";
  const chosenDevice = activeDeviceFilter !== null ? (envById.get(activeDeviceFilter) ?? null) : null;

  const query = useMemo(() => filter.trim().toLowerCase(), [filter]);

  const platform = usePlatform();
  const mac = platform?.platformName === "macos";

  const addTargetHostId = activeDeviceFilter ?? primaryHostId ?? orderedEnvs[0]?.id ?? null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col">
      {/* The list reaches the window's top edge, so its first row is where the window is dragged from, as tall as the
          top bar beside it; on macOS it sits under the window buttons. */}
      <div
        data-tauri-drag-region
        className={cn("flex shrink-0 items-center gap-1 px-2", mac && "mt-7")}
        style={{ height: "var(--topbar-h)" }}
      >
        <ProjectMenu
          projects={visibleProjects}
          value={chosen?.id ?? null}
          allLabel="All projects"
          addHostId={addTargetHostId}
          deviceNames={deviceNames}
          side="bottom"
          onPick={setProjectId}
        >
          <button
            type="button"
            className="flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[14px] text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
          >
            <FolderOpen aria-hidden className="size-[14px] shrink-0" />
            <span className="min-w-0 truncate">{projectName}</span>
            <ChevronDown aria-hidden className="size-[13px] shrink-0" />
          </button>
        </ProjectMenu>

        {multiDevice ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={`Filter by device: ${chosenDevice?.name ?? "All devices"}`}
                title={chosenDevice ? `Showing ${chosenDevice.name}` : "All connected devices"}
                className={cn(
                  "flex h-7 max-w-[42%] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[13.5px] outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring",
                  chosenDevice ? "bg-row-hover text-foreground" : "text-muted-foreground",
                )}
              >
                {chosenDevice ? (
                  <DeviceIcon name={chosenDevice.name} isLocal={chosenDevice.isLocal} className="size-[13px] shrink-0" />
                ) : (
                  <Monitor aria-hidden className="size-[13px] shrink-0" />
                )}
                <span className="min-w-0 truncate">{chosenDevice?.name ?? "All"}</span>
                <ChevronDown aria-hidden className="size-[13px] shrink-0" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-[200px]">
              <DropdownMenuItem
                onSelect={() => {
                  setDeviceId(null);
                  setProjectId(null);
                }}
              >
                <Monitor aria-hidden className="size-[15px] text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate">All devices</span>
                {activeDeviceFilter === null ? <Check aria-hidden className="size-[15px]" /> : null}
              </DropdownMenuItem>
              {orderedEnvs.map((env) => (
                <DropdownMenuItem
                  key={env.id}
                  onSelect={() => {
                    setDeviceId(env.id);
                    setProjectId(null);
                  }}
                >
                  <DeviceIcon name={env.name} isLocal={env.isLocal} className="size-[15px] text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{env.name}</span>
                  {activeDeviceFilter === env.id ? <Check aria-hidden className="size-[15px]" /> : null}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => runCommand("settings.devices")}>
                <Plus aria-hidden className="size-[15px] text-muted-foreground" />
                Manage devices…
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}

        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Settings"
          title="Settings"
          onClick={() => runCommand("settings.open")}
          className="ms-auto size-7 text-muted-foreground hover:text-foreground"
        >
          <Settings2 aria-hidden className="size-[14px]" />
        </Button>
      </div>

      <div className="shrink-0 px-2.5 pb-2">
        <InputGroup className="h-8 rounded-md border-transparent bg-inset shadow-none">
          <InputGroupAddon align="inline-start" className="ps-2">
            <Search aria-hidden className="size-[13px] text-subtle-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Filter sessions"
            aria-label="Filter sessions"
            className="h-full px-2 text-[14px] placeholder:text-subtle-foreground"
          />
        </InputGroup>
      </div>

      <div className="shrink-0 px-2.5 pb-2">
        <button
          type="button"
          onClick={() => {
            startNewSession(chosen?.id ?? null, activeDeviceFilter ?? undefined);
            onOpenSession?.();
          }}
          className="flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2.5 text-[14px] text-muted-foreground outline-none transition-colors hover:bg-row-hover hover:text-foreground focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Plus aria-hidden className="size-[15px]" />
          <span>New session</span>
        </button>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <SessionList
          query={query}
          projectId={chosen?.id ?? null}
          hostId={activeDeviceFilter}
          onOpenSession={onOpenSession}
        />
      </div>

      <UsageFooter />
    </div>
  );
}
