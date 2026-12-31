import { QueryClientProvider, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryClient } from "@/runtime/queryClient";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleAlert,
  ExternalLink,
  Laptop,
  Lock,
  RefreshCw,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { CopyButton } from "@/components/CopyButton";
import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { messageOf } from "@/lib/errors";
import { HARNESSES, harnessLabel } from "@/lib/harness";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import type { SystemChecks } from "@/protocol/SystemChecks";
import type { TailscaleCheck } from "@/protocol/TailscaleCheck";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { HarnessActionButton, HarnessTerminal } from "@/settings/harness/HarnessAction";
import { toggledHarnesses } from "@/settings/harness/harness.logic";
import { readHarness, refreshHarnesses, writeHarness } from "@/settings/harness/harnessApi";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Progress } from "@/ui/progress";
import { Separator } from "@/ui/separator";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

const STEPS = [
  { id: "welcome", title: "Welcome", icon: Sparkles },
  { id: "harnesses", title: "Agents", icon: Terminal },
  { id: "tools", title: "Tools", icon: Wrench },
  { id: "tailscale", title: "Tailscale", icon: Shield },
] as const;

const HIGHLIGHTS = [
  { icon: Terminal, title: "Coding agents", desc: "Detect installed CLIs and choose which to enable." },
  { icon: Wrench, title: "CLI tools", desc: "Check Git, Node.js, GitHub CLI, and editors." },
  { icon: Shield, title: "Remote access", desc: "Connect from your phone or another desktop privately." },
] as const;

function StatusBadge({ ok, warn, label }: { ok: boolean; warn?: boolean; label: string }) {
  return (
    <Badge
      variant={!ok && warn ? "outline" : "secondary"}
      className={cn("gap-1", ok ? "text-state-open" : warn ? "border-warning/40 text-warning" : "text-muted-foreground")}
    >
      {ok ? <CheckCircle2 aria-hidden className="size-3" /> : <CircleAlert aria-hidden className="size-3" />}
      {label}
    </Badge>
  );
}

function StepHeader({
  title,
  description,
  busy,
  onRecheck,
}: {
  title: string;
  description: string;
  busy: boolean;
  onRecheck: () => void;
}) {
  return (
    <div className="flex items-start justify-between gap-2">
      <div className="flex flex-col gap-0.5">
        <h2 className="text-base font-medium tracking-tight text-foreground">{title}</h2>
        <p className="text-xs text-muted-foreground">{description}</p>
      </div>
      <Button type="button" size="compact" variant="secondary" onClick={onRecheck} disabled={busy} className="shrink-0">
        {busy ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
        Recheck
      </Button>
    </div>
  );
}

/** One thing the wizard checked: its name and badge over what is known about it, then what can be done. */
function CheckRow({ name, badge, detail, children }: { name: ReactNode; badge?: ReactNode; detail: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 sm:flex-nowrap">
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex items-center gap-2">
          {name}
          {badge}
        </div>
        {detail}
      </div>
      {children}
    </div>
  );
}

function Name({ children }: { children: ReactNode }) {
  return <span className="text-sm font-medium text-foreground">{children}</span>;
}

function Checking({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
      <Spinner />
      {children}
    </div>
  );
}

function LinkButton({ children, onClick, className }: { children: ReactNode; onClick: () => void; className?: string }) {
  return (
    <Button type="button" size="compact" variant="secondary" onClick={onClick} className={className}>
      {children}
      <ExternalLink aria-hidden className="size-3" />
    </Button>
  );
}

/** First-time setup of the primary host. */
export function SetupWizardPage({ onComplete }: { onComplete: () => void }) {
  return (
    <QueryClientProvider client={queryClient}>
      <SetupWizard onComplete={onComplete} />
    </QueryClientProvider>
  );
}

export function SetupWizard({ onComplete }: { onComplete: () => void }) {
  const platform = usePlatform();
  const harnesses = useAppStore((s) => s.harnesses);
  const connected = useAppStore((s) => s.status === "open");
  const [step, setStep] = useState(0);
  const [busyHarness, setBusyHarness] = useState<Harness | null>(null);
  const [recheckingHarnesses, setRecheckingHarnesses] = useState(false);
  const [harnessReloads, setHarnessReloads] = useState(0);
  const [terminalAction, setTerminalAction] = useState<HarnessTerminalAction | null>(null);
  const [enablingHttps, setEnablingHttps] = useState(false);
  const [tailscaleOverride, setTailscaleOverride] = useState<TailscaleCheck | null>(null);
  const [tailscaleError, setTailscaleError] = useState<string | null>(null);

  const configs = useQueries({
    queries: HARNESSES.map((harness) => ({
      queryKey: ["setup", connected, harness, harnessReloads, harnesses.find((h) => h.harness === harness)?.problem],
      queryFn: () => readHarness(harness),
      enabled: step >= 1,
      retry: false,
    })),
  });

  const queryClient = useQueryClient();
  const visitedAgents = useRef(false);
  const visitedTools = useRef(false);
  const checksQuery = useQuery<SystemChecks>({
    queryKey: ["platform", "checks"],
    queryFn: () => api.platformChecks(),
    enabled: step >= 2,
    staleTime: 0,
  });

  // Going back to Agents or Tools must show the current probes, not the answers cached when the step was last shown.
  useEffect(() => {
    if (step === 1) {
      if (visitedAgents.current) void queryClient.invalidateQueries({ queryKey: ["setup"] });
      else visitedAgents.current = true;
    } else if (step === 2) {
      if (visitedTools.current) void queryClient.invalidateQueries({ queryKey: ["platform", "checks"] });
      else visitedTools.current = true;
    }
  }, [step, queryClient]);

  const checks = checksQuery.data ?? null;
  const tailscale = tailscaleOverride ?? checks?.tailscale ?? null;
  const enabledHarnesses = harnesses.filter((h) => h.enabled).map((h) => h.harness);
  const agents = HARNESSES.map((harnessId, index) => {
    const info = harnesses.find((item) => item.harness === harnessId);
    const { data, error } = configs[index];
    const setup = data?.setup;
    const enabled = info?.enabled ?? data?.enabled ?? false;
    const problem = info ? info.problem : data?.problem;
    const ready = enabled && setup?.installed && setup.authenticated === true && !problem && !error;
    return { harnessId, info, setup, enabled, problem, ready, error };
  });
  const readyHarnessesCount = agents.filter((agent) => agent.ready).length;
  const isLast = step === STEPS.length - 1;

  const openLink = (url: string) => {
    if (platform) void platform.openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleToggleHarness = (harness: Harness) => {
    setBusyHarness(harness);
    void writeHarness(harness, "enabled_harnesses", toggledHarnesses(enabledHarnesses, harness))
      .catch((err: unknown) => toast.error("Could not update the agent", { description: messageOf(err) }))
      .finally(() => setBusyHarness(null));
  };

  const handleRecheckHarnesses = () => {
    setRecheckingHarnesses(true);
    void refreshHarnesses()
      .then(() => setHarnessReloads((count) => count + 1))
      .catch((err: unknown) => toast.error("Could not check the agents again", { description: messageOf(err) }))
      .finally(() => setRecheckingHarnesses(false));
  };

  const handleRecheckTools = () => {
    setTailscaleOverride(null);
    setTailscaleError(null);
    void checksQuery.refetch();
  };

  const handleEnableHttps = () => {
    setEnablingHttps(true);
    setTailscaleError(null);
    void api
      .enableTailscaleHttps()
      .then((updated) => {
        setTailscaleOverride(updated);
        toast.success("HTTPS enabled");
      })
      .catch((err: unknown) => setTailscaleError(messageOf(err)))
      .finally(() => setEnablingHttps(false));
  };

  return (
    <div className="flex h-full min-h-0 flex-col items-center overflow-y-auto bg-window p-2 sm:p-6">
      <div className="my-auto flex w-full max-w-xl shrink-0 flex-col overflow-hidden rounded-xl bg-card shadow-xl ring-1 ring-foreground/10">
        <div className="flex flex-col gap-3 px-6 pt-5 pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <img src="/icon.png" alt="m4code" className="size-6 rounded-md" />
              <span className="text-sm font-medium tracking-tight text-foreground">m4code setup</span>
            </div>
            <span className="text-xs text-muted-foreground">Step {step + 1} of {STEPS.length}</span>
          </div>
          <Progress value={((step + 1) / STEPS.length) * 100} className="h-1.5" />
          <nav aria-label="Setup steps" className="grid grid-cols-4 gap-1.5">
            {STEPS.map((item, idx) => {
              const Icon = item.icon;
              const active = idx === step;
              const done = idx < step;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setStep(idx)}
                  aria-current={active ? "step" : undefined}
                  className={cn(
                    "flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs transition-colors",
                    active
                      ? "bg-secondary font-medium text-foreground"
                      : done
                        ? "text-foreground/80 hover:bg-secondary/60"
                        : "text-muted-foreground hover:bg-secondary/40",
                  )}
                >
                  {done ? <Check aria-hidden className="size-3.5 text-state-open" /> : <Icon aria-hidden className="size-3.5" />}
                  <span>{item.title}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <Separator />

        <div className="flex min-h-[320px] flex-col gap-4 px-4 py-5 sm:px-6">
          {step === 0 && (
            <div className="flex flex-1 flex-col justify-center gap-4">
              <div className="flex flex-col gap-1.5">
                <h1 className="text-lg font-semibold tracking-tight text-foreground">Welcome to m4code</h1>
                <p className="text-sm text-muted-foreground">
                  Run Claude Code, Codex, OpenCode, Google Antigravity, and Mistral Vibe side by side using the CLIs
                  and sign-ins you already have on this machine.
                </p>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {HIGHLIGHTS.map(({ icon: Icon, title, desc }) => (
                  <div key={title} className="flex flex-col gap-1 rounded-lg bg-background/60 p-3">
                    <Icon aria-hidden className="size-4 text-muted-foreground" />
                    <span className="text-xs font-medium text-foreground">{title}</span>
                    <span className="text-xs text-muted-foreground">{desc}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {step === 1 && (
            <div className="flex flex-1 flex-col gap-3">
              <StepHeader
                title="Coding agents"
                description={
                  readyHarnessesCount > 0
                    ? `${readyHarnessesCount} ${readyHarnessesCount === 1 ? "agent" : "agents"} ready on this machine. You can finish now or continue to optional tools and remote access.`
                    : "You only need one agent. Choose one you have an account with, install it, sign in and turn it on."
                }
                busy={recheckingHarnesses}
                onRecheck={handleRecheckHarnesses}
              />
              <div className="flex flex-col rounded-lg bg-background">
                {agents.map(({ harnessId, info, setup, enabled, problem, ready, error }) => {
                  const label = harnessLabel(harnessId, info);
                  const action = { harness: harnessId, name: label, onAction: setTerminalAction };
                  const installed = setup?.installed;
                  const signedIn = setup?.authenticated === true;
                  const needsSignIn = installed && setup.authenticated === false;
                  const modelsCount = info?.models.length ?? 0;
                  const badgeLabel = error ? "Check failed"
                    : !setup ? "Checking…"
                    : !installed ? "Not installed"
                    : needsSignIn ? "Not signed in"
                    : !enabled ? "Off"
                    : problem ? "Not ready"
                    : !signedIn ? "Installed"
                    : modelsCount > 0 ? `Ready · ${modelsCount} ${modelsCount === 1 ? "model" : "models"}`
                    : "Ready";
                  const subtitle = error ? `${messageOf(error)}. Select Recheck to try again.`
                    : !setup ? null
                    : !installed ? `Install ${label} on this computer.`
                    : needsSignIn ? `Sign in with your ${label} account.`
                    : !enabled ? `Turn on ${label} to use it for new chats.`
                    : problem ?? (!signedIn ? "Sign in if you haven't already." : setup.account ? `Signed in as ${setup.account}` : null);
                  return (
                    <CheckRow
                      key={harnessId}
                      name={
                        <>
                          <HarnessLogo harness={harnessId} size={14} className="shrink-0 text-primary" />
                          <Name>{label}</Name>
                        </>
                      }
                      badge={
                        <StatusBadge
                          ok={!!ready}
                          warn={!!(error || needsSignIn || (installed && problem && enabled))}
                          label={badgeLabel}
                        />
                      }
                      detail={
                        subtitle && (
                          <span className="break-words text-xs text-muted-foreground" title={subtitle}>
                            {subtitle}
                          </span>
                        )
                      }
                    >
                      <div className="flex shrink-0 items-center gap-2">
                        {!setup ? null : !installed ? (
                          <HarnessActionButton {...action} kind="install" />
                        ) : signedIn ? (
                          <HarnessActionButton
                            {...action}
                            kind="switchAccount"
                            bare
                            variant="ghost"
                            className="text-muted-foreground hover:text-foreground"
                          />
                        ) : (
                          <HarnessActionButton {...action} kind="signIn" />
                        )}
                        <Switch
                          aria-label={`Enable ${label}`}
                          checked={enabled}
                          disabled={!info || busyHarness !== null || (enabled && enabledHarnesses.length === 1)}
                          onCheckedChange={() => handleToggleHarness(harnessId)}
                        />
                      </div>
                    </CheckRow>
                  );
                })}
              </div>
            </div>
          )}

          {step === 2 && (
            <div className="flex flex-1 flex-col gap-3">
              <StepHeader
                title="Tools & environment"
                description="Local CLIs that power checkpoints, ACP adapters, the GitHub pane, and editor hand-off."
                busy={checksQuery.isFetching}
                onRecheck={handleRecheckTools}
              />
              {checksQuery.isLoading ? (
                <Checking>Checking local tools…</Checking>
              ) : checksQuery.isError ? (
                <p role="alert" className="text-xs text-destructive">Could not check tools: {messageOf(checksQuery.error)}</p>
              ) : checks ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col rounded-lg bg-background">
                    {checks.tools.map((tool) => {
                      const fullyReady = tool.installed && tool.authenticated !== false;
                      const needsAuth = tool.installed && tool.authenticated === false;
                      return (
                        <CheckRow
                          key={tool.id}
                          name={<Name>{tool.label}</Name>}
                          badge={
                            <StatusBadge
                              ok={fullyReady}
                              warn={needsAuth}
                              label={
                                fullyReady
                                  ? tool.authenticated ? "Signed in" : "Installed"
                                  : needsAuth ? "Not signed in" : "Not installed"
                              }
                            />
                          }
                          detail={
                            (tool.version || tool.detail) && (
                              <span className="truncate font-mono text-xs text-muted-foreground">{tool.detail ?? tool.version}</span>
                            )
                          }
                        />
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-background px-3 py-2.5">
                    <div className="flex items-center gap-2">
                      <Laptop aria-hidden className="size-4 text-muted-foreground" />
                      <Name>Editors</Name>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {checks.editors.map((ed) => (
                        <StatusBadge key={ed.id} ok={ed.available} label={ed.available ? ed.label : `${ed.label} (missing)`} />
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {step === 3 && (
            <div className="flex flex-1 flex-col gap-3">
              <StepHeader
                title="Remote access"
                description="Other devices connect over your private Tailscale network. Manage access in Settings > Devices."
                busy={checksQuery.isFetching}
                onRecheck={handleRecheckTools}
              />
              {checksQuery.isLoading && tailscale === null ? (
                <Checking>Checking Tailscale…</Checking>
              ) : tailscale ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col rounded-lg bg-background">
                    <CheckRow
                      name={<Name>Tailscale CLI</Name>}
                      detail={
                        <span className="text-xs text-muted-foreground">
                          {tailscale.installed
                            ? tailscale.connected
                              ? `Connected${tailscale.ipv4 ? ` · ${tailscale.ipv4}` : ""}`
                              : "Installed, but not connected to your tailnet."
                            : "Install Tailscale to connect from another device."}
                        </span>
                      }
                    >
                      <StatusBadge
                        ok={tailscale.installed && tailscale.connected}
                        warn={tailscale.installed && !tailscale.connected}
                        label={tailscale.installed ? (tailscale.connected ? "Connected" : "Disconnected") : "Not installed"}
                      />
                    </CheckRow>
                    <CheckRow
                      name={
                        <>
                          <Lock aria-hidden className="size-3.5 text-muted-foreground" />
                          <Name>HTTPS</Name>
                        </>
                      }
                      detail={
                        <span className="text-xs text-muted-foreground">
                          {tailscale.httpsUrl
                            ? "Ready for mobile Safari (iOS) and Chrome (Android)."
                            : "Required to connect from the hosted HTTPS web app on mobile."}
                        </span>
                      }
                    >
                      <StatusBadge
                        ok={Boolean(tailscale.httpsUrl)}
                        warn={tailscale.connected && !tailscale.httpsUrl}
                        label={tailscale.httpsUrl ? "HTTPS active" : "Not active"}
                      />
                    </CheckRow>
                  </div>

                  {tailscale.httpsUrl ? (
                    <div className="flex items-center gap-2 rounded-lg bg-background/60 px-3 py-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{tailscale.httpsUrl}</code>
                      <CopyButton value={tailscale.httpsUrl} label="Copy HTTPS URL" />
                    </div>
                  ) : tailscale.connected ? (
                    <div className="flex flex-col gap-2 rounded-lg bg-background/60 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          Enable MagicDNS &amp; HTTPS Certificates in Tailscale, then activate HTTPS here.
                        </span>
                        <div className="flex items-center gap-1.5">
                          <LinkButton onClick={() => openLink("https://login.tailscale.com/admin/dns")}>Admin DNS</LinkButton>
                          <Button type="button" size="compact" onClick={handleEnableHttps} disabled={enablingHttps}>
                            {enablingHttps ? <Spinner className="size-3" /> : <Lock aria-hidden className="size-3" />}
                            Enable HTTPS
                          </Button>
                        </div>
                      </div>
                      {(tailscaleError || tailscale.httpsError) && (
                        <p role="alert" className="text-xs text-destructive">{tailscaleError ?? tailscale.httpsError}</p>
                      )}
                    </div>
                  ) : !tailscale.installed ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg bg-background/60 px-3 py-2.5">
                      <span className="text-xs text-muted-foreground">
                        You can skip this and set up remote access later.
                      </span>
                      <LinkButton onClick={() => openLink("https://tailscale.com/download")} className="shrink-0">Get Tailscale</LinkButton>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          )}
        </div>

        <Separator />

        <div className="flex items-center justify-between gap-2 px-6 py-4">
          {step === 0 ? (
            <Button type="button" variant="ghost" size="sm" onClick={onComplete} className="-ml-3">Skip setup</Button>
          ) : (
            <Button type="button" variant="secondary" size="sm" onClick={() => setStep(step - 1)}>
              <ArrowLeft aria-hidden className="size-3.5" />
              Back
            </Button>
          )}
          <div className="flex items-center gap-2">
            {step > 0 && !isLast && (
              <Button type="button" variant="ghost" size="sm" onClick={onComplete}>
                {step === 1 && readyHarnessesCount > 0 ? "Finish setup" : "Skip"}
              </Button>
            )}
            {isLast ? (
              <Button type="button" size="sm" onClick={onComplete}>
                <Check aria-hidden className="size-3.5" />
                Finish setup
              </Button>
            ) : (
              <Button type="button" size="sm" onClick={() => setStep(step + 1)} className="gap-1.5">
                {step === 0 ? "Get started" : "Continue"}
                <ArrowRight aria-hidden className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>
      <HarnessTerminal
        action={terminalAction}
        onClose={() => setTerminalAction(null)}
        onFinished={handleRecheckHarnesses}
        onNextAction={setTerminalAction}
      />
    </div>
  );
}
