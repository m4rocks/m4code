import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleAlert,
  Copy,
  Download,
  ExternalLink,
  Laptop,
  Lock,
  LogIn,
  RefreshCw,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { toast } from "sonner";

import { HarnessLogo } from "@/components/HarnessLogo";
import type { HarnessTerminalAction } from "@/components/HarnessTerminalDialog";
import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import type { HarnessConfig } from "@/protocol/HarnessConfig";
import type { SystemChecks } from "@/protocol/SystemChecks";
import type { TailscaleCheck } from "@/protocol/TailscaleCheck";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { toggledHarnesses } from "@/settings/harness/harness.logic";
import { readHarness, refreshHarnesses, writeHarness } from "@/settings/harness/harnessApi";
import { HARNESSES, harnessLabel } from "@/settings/settings.logic";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Progress } from "@/ui/progress";
import { Separator } from "@/ui/separator";
import { Spinner } from "@/ui/spinner";
import { Switch } from "@/ui/switch";

// xterm comes with it, so it loads when an install or sign-in first opens a terminal, not with the app.
const HarnessTerminalDialog = lazy(() =>
  import("@/components/HarnessTerminalDialog").then((m) => ({ default: m.HarnessTerminalDialog })),
);

const STEPS = [
  { id: "welcome", title: "Welcome", icon: Sparkles },
  { id: "harnesses", title: "Agents", icon: Terminal },
  { id: "tools", title: "Tools", icon: Wrench },
  { id: "tailscale", title: "Tailscale", icon: Shield },
] as const;

const HIGHLIGHTS = [
  { icon: Terminal, title: "Coding agents", desc: "Detect installed CLIs and choose which to enable." },
  { icon: Wrench, title: "CLI tools", desc: "Check Git, Node.js, GitHub CLI, and editors." },
  { icon: Shield, title: "Tailscale access", desc: "Connect from your phone or another desktop privately." },
] as const;

interface Props {
  onComplete: () => void;
  hostId?: string | null;
}

function StatusBadge({ ok, warn, label }: { ok: boolean; warn?: boolean; label: string }) {
  return (
    <Badge
      variant={!ok && warn ? "outline" : "secondary"}
      className={cn("gap-1", ok ? "text-state-open" : warn ? "border-amber-500/40 text-amber-500" : "text-muted-foreground")}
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
      <Button type="button" size="sm" variant="outline" onClick={onRecheck} disabled={busy} className="shrink-0 gap-1.5">
        {busy ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
        Recheck
      </Button>
    </div>
  );
}

export function SetupWizard({ onComplete, hostId = null }: Props) {
  const platform = usePlatform();
  const harnesses = useAppStore((s) => s.harnesses);
  const [step, setStep] = useState(0);
  const [busyHarness, setBusyHarness] = useState<Harness | null>(null);
  const [recheckingHarnesses, setRecheckingHarnesses] = useState(false);
  const [harnessConfigs, setHarnessConfigs] = useState<Partial<Record<Harness, HarnessConfig>>>({});
  const [harnessReloads, setHarnessReloads] = useState(0);
  const [terminalAction, setTerminalAction] = useState<HarnessTerminalAction | null>(null);
  const [enablingHttps, setEnablingHttps] = useState(false);
  const [tailscaleOverride, setTailscaleOverride] = useState<TailscaleCheck | null>(null);
  const [tailscaleError, setTailscaleError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  useEffect(() => {
    let live = true;
    void Promise.all(HARNESSES.map((harnessId) => readHarness(harnessId, hostId).catch(() => null))).then((results) => {
      if (!live) return;
      const next: Partial<Record<Harness, HarnessConfig>> = {};
      for (const config of results) {
        if (config !== null) next[config.harness] = config;
      }
      setHarnessConfigs(next);
    });
    return () => {
      live = false;
    };
  }, [hostId, harnessReloads, harnesses]);

  const checksQuery = useQuery<SystemChecks>({
    queryKey: ["platform", "checks", hostId],
    queryFn: () => api.platformChecks(hostId),
    staleTime: 30_000,
  });

  const checks = checksQuery.data ?? null;
  const tailscale = tailscaleOverride ?? checks?.tailscale ?? null;
  const enabledHarnesses = harnesses.filter((h) => h.enabled).map((h) => h.harness);
  const readyHarnessesCount = harnesses.filter((h) => h.problem === null).length;
  const isLast = step === STEPS.length - 1;

  const openLink = (url: string) => {
    if (platform) void platform.openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleToggleHarness = (harness: Harness) => {
    setBusyHarness(harness);
    void writeHarness(harness, "enabled_harnesses", toggledHarnesses(enabledHarnesses, harness), hostId)
      .catch((err: unknown) => toast.error("Could not update harness", { description: messageOf(err) }))
      .finally(() => setBusyHarness(null));
  };

  const handleRecheckHarnesses = () => {
    setRecheckingHarnesses(true);
    void refreshHarnesses(hostId)
      .then(() => setHarnessReloads((count) => count + 1))
      .catch((err: unknown) => toast.error("Could not recheck harnesses", { description: messageOf(err) }))
      .finally(() => setRecheckingHarnesses(false));
  };

  const handleHarnessActionFinished = () => {
    setHarnessReloads((count) => count + 1);
    void refreshHarnesses(hostId).catch(() => {});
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
      .enableTailscaleHttps(hostId)
      .then((updated) => {
        setTailscaleOverride(updated);
        toast.success("Tailscale HTTPS enabled");
      })
      .catch((err: unknown) => setTailscaleError(messageOf(err)))
      .finally(() => setEnablingHttps(false));
  };

  const copyHttpsUrl = (url: string) => {
    void navigator.clipboard.writeText(url).then(
      () => {
        setCopiedUrl(true);
        window.setTimeout(() => setCopiedUrl(false), 1500);
      },
      () => toast.error("Cannot copy to clipboard"),
    );
  };

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center overflow-y-auto bg-window p-6">
      <div className="flex w-full max-w-xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-sm">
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

        <div className="flex min-h-[320px] flex-col gap-4 px-6 py-5">
          {step === 0 && (
            <div className="flex flex-1 flex-col justify-center gap-4">
              <div className="flex flex-col gap-1.5">
                <h1 className="text-lg font-semibold tracking-tight text-foreground">Welcome to m4code</h1>
                <p className="text-sm text-muted-foreground">
                  Run Claude Code, Codex, OpenCode, and Google Antigravity side by side using the CLIs and sign-ins you
                  already have on this machine.
                </p>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {HIGHLIGHTS.map(({ icon: Icon, title, desc }) => (
                  <div key={title} className="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3">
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
                    ? `${readyHarnessesCount} ${readyHarnessesCount === 1 ? "agent" : "agents"} ready on this machine. Toggle the ones you want to use.`
                    : "Install and sign in to at least one CLI agent, then recheck."
                }
                busy={recheckingHarnesses}
                onRecheck={handleRecheckHarnesses}
              />
              <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background/50">
                {HARNESSES.map((harnessId) => {
                  const info = harnesses.find((item) => item.harness === harnessId);
                  const config = harnessConfigs[harnessId];
                  const setup = config?.setup;
                  const label = harnessLabel(harnessId, info);
                  const enabled = info?.enabled ?? false;
                  const problem = info?.problem ?? null;
                  const installed = setup ? setup.installed : info !== undefined && problem === null;
                  const signedIn = setup?.authenticated === true;
                  const needsSignIn = installed && setup?.authenticated === false;
                  const ready = installed && !needsSignIn && problem === null;
                  const modelsCount = info?.models.length ?? 0;
                  const badgeLabel =
                    ready
                      ? modelsCount > 0
                        ? `Ready · ${modelsCount} ${modelsCount === 1 ? "model" : "models"}`
                        : "Ready"
                      : needsSignIn
                        ? "Not signed in"
                        : setup !== undefined && !setup.installed
                          ? "Not installed"
                          : info !== undefined
                            ? "Not ready"
                            : "Checking…";
                  const subtitle =
                    signedIn && setup?.account
                      ? `Signed in as ${setup.account}`
                      : problem
                        ? problem
                        : needsSignIn
                          ? "CLI installed — sign in to start using it."
                          : setup && !setup.installed && setup.installCommand
                            ? setup.installCommand
                            : null;
                  return (
                    <div key={harnessId} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <HarnessLogo harness={harnessId} size={14} className="shrink-0 text-primary" />
                          <span className="text-sm font-medium text-foreground">{label}</span>
                          <StatusBadge
                            ok={ready}
                            warn={needsSignIn || (info !== undefined && problem !== null && enabled)}
                            label={badgeLabel}
                          />
                        </div>
                        {subtitle && (
                          <span className="truncate text-xs text-muted-foreground" title={subtitle}>
                            {subtitle}
                          </span>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        {setup !== undefined && !setup.installed ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            aria-label={`Install ${label}`}
                            onClick={() => setTerminalAction({ harness: harnessId, name: label, kind: "install" })}
                            className="gap-1"
                          >
                            <Download aria-hidden className="size-3" />
                            Install
                          </Button>
                        ) : installed ? (
                          signedIn ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              aria-label={`Switch ${label} account`}
                              onClick={() => setTerminalAction({ harness: harnessId, name: label, kind: "switchAccount" })}
                              className="text-muted-foreground hover:text-foreground"
                            >
                              Switch account
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              aria-label={`Sign in to ${label}`}
                              onClick={() => setTerminalAction({ harness: harnessId, name: label, kind: "signIn" })}
                              className="gap-1"
                            >
                              <LogIn aria-hidden className="size-3" />
                              Sign in
                            </Button>
                          )
                        ) : null}
                        <Switch
                          aria-label={`Enable ${label}`}
                          checked={enabled}
                          disabled={busyHarness === harnessId}
                          onCheckedChange={() => handleToggleHarness(harnessId)}
                        />
                      </div>
                    </div>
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
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Spinner />
                  Checking local tools…
                </div>
              ) : checksQuery.isError ? (
                <p role="alert" className="text-xs text-destructive">Could not check tools: {messageOf(checksQuery.error)}</p>
              ) : checks ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background/50">
                    {checks.tools.map((tool) => {
                      const fullyReady = tool.installed && tool.authenticated !== false;
                      const needsAuth = tool.installed && tool.authenticated === false;
                      return (
                        <div key={tool.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                          <div className="flex min-w-0 flex-col gap-0.5">
                            <div className="flex items-center gap-2">
                              <span className="text-sm font-medium text-foreground">{tool.label}</span>
                              <StatusBadge
                                ok={fullyReady}
                                warn={needsAuth}
                                label={
                                  fullyReady
                                    ? tool.authenticated ? "Signed in" : "Installed"
                                    : needsAuth ? "Not signed in" : "Not installed"
                                }
                              />
                            </div>
                            {(tool.version || tool.detail) && (
                              <span className="truncate font-mono text-[11px] text-muted-foreground">{tool.detail ?? tool.version}</span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/50 px-3.5 py-2.5">
                    <div className="flex items-center gap-2">
                      <Laptop aria-hidden className="size-4 text-muted-foreground" />
                      <span className="text-sm font-medium text-foreground">Editors</span>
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
                title="Remote access via Tailscale"
                description="Remote devices connect exclusively over your private Tailscale network — never exposed to the public internet."
                busy={checksQuery.isFetching}
                onRecheck={handleRecheckTools}
              />
              {checksQuery.isLoading && tailscale === null ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Spinner />
                  Checking Tailscale…
                </div>
              ) : tailscale ? (
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background/50">
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <div className="flex flex-col gap-0.5">
                        <span className="text-sm font-medium text-foreground">Tailscale CLI</span>
                        <span className="text-xs text-muted-foreground">
                          {tailscale.installed
                            ? tailscale.connected
                              ? `Connected${tailscale.ipv4 ? ` · ${tailscale.ipv4}` : ""}`
                              : "Installed, but not connected to your tailnet."
                            : "Optional — install Tailscale to access m4code from your phone or other desktops."}
                        </span>
                      </div>
                      <StatusBadge
                        ok={tailscale.installed && tailscale.connected}
                        warn={tailscale.installed && !tailscale.connected}
                        label={tailscale.installed ? (tailscale.connected ? "Connected" : "Disconnected") : "Not installed"}
                      />
                    </div>
                    <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-1.5">
                          <Lock aria-hidden className="size-3.5 text-muted-foreground" />
                          <span className="text-sm font-medium text-foreground">Tailscale HTTPS</span>
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {tailscale.httpsUrl
                            ? "Ready for mobile Safari (iOS) and Chrome (Android)."
                            : "Required to connect from the hosted HTTPS web app on mobile."}
                        </span>
                      </div>
                      <StatusBadge
                        ok={Boolean(tailscale.httpsUrl)}
                        warn={tailscale.connected && !tailscale.httpsUrl}
                        label={tailscale.httpsUrl ? "HTTPS active" : "Not active"}
                      />
                    </div>
                  </div>

                  {tailscale.httpsUrl ? (
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-background/60 px-3 py-2">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{tailscale.httpsUrl}</code>
                      <Button type="button" size="icon-xs" variant="ghost" aria-label="Copy Tailscale HTTPS URL" onClick={() => copyHttpsUrl(tailscale.httpsUrl!)}>
                        {copiedUrl ? <Check aria-hidden className="size-3.5 text-state-open" /> : <Copy aria-hidden className="size-3.5" />}
                      </Button>
                    </div>
                  ) : tailscale.connected ? (
                    <div className="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs text-muted-foreground">
                          Enable MagicDNS &amp; HTTPS Certificates in Tailscale, then activate HTTPS here.
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button type="button" size="sm" variant="outline" onClick={() => openLink("https://login.tailscale.com/admin/dns")} className="gap-1 text-xs">
                            Admin DNS
                            <ExternalLink aria-hidden className="size-3" />
                          </Button>
                          <Button type="button" size="sm" onClick={handleEnableHttps} disabled={enablingHttps} className="gap-1.5 text-xs">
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
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2.5">
                      <span className="text-xs text-muted-foreground">
                        You can skip this for now and enable Tailscale any time in Settings → Devices.
                      </span>
                      <Button type="button" size="sm" variant="outline" onClick={() => openLink("https://tailscale.com/download")} className="shrink-0 gap-1 text-xs">
                        Get Tailscale
                        <ExternalLink aria-hidden className="size-3" />
                      </Button>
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
            <Button type="button" variant="ghost" size="sm" onClick={onComplete}>Skip setup</Button>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={() => setStep((s) => Math.max(0, s - 1))} className="gap-1.5">
              <ArrowLeft aria-hidden className="size-3.5" />
              Back
            </Button>
          )}
          <div className="flex items-center gap-2">
            {step > 0 && !isLast && (
              <Button type="button" variant="ghost" size="sm" onClick={onComplete}>Skip</Button>
            )}
            {isLast ? (
              <Button type="button" size="sm" onClick={onComplete} className="gap-1.5">
                <Check aria-hidden className="size-3.5" />
                Finish setup
              </Button>
            ) : (
              <Button type="button" size="sm" onClick={() => setStep((s) => Math.min(STEPS.length - 1, s + 1))} className="gap-1.5">
                {step === 0 ? "Get started" : "Continue"}
                <ArrowRight aria-hidden className="size-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>
      {terminalAction === null ? null : (
        <Suspense fallback={null}>
          <HarnessTerminalDialog
            action={terminalAction}
            hostId={hostId}
            onClose={() => setTerminalAction(null)}
            onFinished={handleHarnessActionFinished}
          />
        </Suspense>
      )}
    </div>
  );
}
