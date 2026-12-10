import { useQuery } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  CircleAlert,
  Copy,
  ExternalLink,
  Laptop,
  Lock,
  RefreshCw,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";

import { messageOf } from "@/lib/errors";
import { usePlatform } from "@/platform/usePlatform";
import type { Harness } from "@/protocol/Harness";
import type { SystemChecks } from "@/protocol/SystemChecks";
import type { TailscaleCheck } from "@/protocol/TailscaleCheck";
import { api } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { toggledHarnesses } from "@/settings/harness/harness.logic";
import { refreshHarnesses, writeHarness } from "@/settings/harness/harnessApi";
import { HARNESSES, harnessLabel } from "@/settings/settings.logic";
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

interface Props {
  /** Called when the user finishes or skips first-run setup. */
  onComplete: () => void;
  /** Optional host override; defaults to the local/primary host. */
  hostId?: string | null;
}

function StatusBadge({ ok, warn, label }: { ok: boolean; warn?: boolean; label: string }) {
  if (ok) {
    return (
      <Badge variant="secondary" className="gap-1 text-state-open">
        <CheckCircle2 aria-hidden className="size-3" />
        {label}
      </Badge>
    );
  }
  return (
    <Badge variant={warn ? "outline" : "secondary"} className={warn ? "gap-1 text-amber-500 border-amber-500/40" : "gap-1 text-muted-foreground"}>
      <CircleAlert aria-hidden className="size-3" />
      {label}
    </Badge>
  );
}

/**
 * Multi-step first-run setup wizard for the desktop build: checks installed coding-agent harnesses, CLI tools
 * (`git`, `node`, `gh`, editors), and Tailscale HTTPS remote access.
 */
export function SetupWizard({ onComplete, hostId = null }: Props) {
  const platform = usePlatform();
  const harnesses = useAppStore((state) => state.harnesses);
  const [step, setStep] = useState(0);
  const [busyHarness, setBusyHarness] = useState<Harness | null>(null);
  const [recheckingHarnesses, setRecheckingHarnesses] = useState(false);
  const [enablingHttps, setEnablingHttps] = useState(false);
  const [tailscaleOverride, setTailscaleOverride] = useState<TailscaleCheck | null>(null);
  const [tailscaleError, setTailscaleError] = useState<string | null>(null);
  const [copiedUrl, setCopiedUrl] = useState(false);

  const checksQuery = useQuery<SystemChecks>({
    queryKey: ["platform", "checks", hostId],
    queryFn: () => api.platformChecks(hostId),
    staleTime: 30_000,
  });

  const checks = checksQuery.data ?? null;
  const tailscale = tailscaleOverride ?? checks?.tailscale ?? null;
  const enabledHarnesses = harnesses.filter((h) => h.enabled).map((h) => h.harness);
  const readyHarnessesCount = harnesses.filter((h) => h.problem === null).length;

  const progress = ((step + 1) / STEPS.length) * 100;
  const isLast = step === STEPS.length - 1;

  const openLink = (url: string) => {
    if (platform) void platform.openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleToggleHarness = (harness: Harness) => {
    const next = toggledHarnesses(enabledHarnesses, harness);
    setBusyHarness(harness);
    void writeHarness(harness, "enabled_harnesses", next, hostId)
      .catch((error: unknown) => {
        toast.error("Could not update harness", { description: messageOf(error) });
      })
      .finally(() => setBusyHarness(null));
  };

  const handleRecheckHarnesses = () => {
    setRecheckingHarnesses(true);
    void refreshHarnesses(hostId)
      .catch((error: unknown) => {
        toast.error("Could not recheck harnesses", { description: messageOf(error) });
      })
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
      .enableTailscaleHttps(hostId)
      .then((updated) => {
        setTailscaleOverride(updated);
        toast.success("Tailscale HTTPS enabled");
      })
      .catch((error: unknown) => {
        const msg = messageOf(error);
        setTailscaleError(msg);
      })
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
        {/* Stepper header */}
        <div className="flex flex-col gap-3 px-6 pt-5 pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <img src="/icon.png" alt="m4code" className="size-6 rounded-md" />
              <span className="text-sm font-medium tracking-tight text-foreground">m4code setup</span>
            </div>
            <span className="text-xs text-muted-foreground">
              Step {step + 1} of {STEPS.length}
            </span>
          </div>
          <Progress value={progress} className="h-1.5" />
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
                  className={
                    active
                      ? "flex items-center justify-center gap-1.5 rounded-md bg-secondary px-2 py-1.5 text-xs font-medium text-foreground transition-colors"
                      : done
                        ? "flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-foreground/80 hover:bg-secondary/60 transition-colors"
                        : "flex items-center justify-center gap-1.5 rounded-md px-2 py-1.5 text-xs text-muted-foreground hover:bg-secondary/40 transition-colors"
                  }
                >
                  {done ? <Check aria-hidden className="size-3.5 text-state-open" /> : <Icon aria-hidden className="size-3.5" />}
                  <span>{item.title}</span>
                </button>
              );
            })}
          </nav>
        </div>

        <Separator />

        {/* Step body */}
        <div className="flex min-h-[320px] flex-col gap-4 px-6 py-5">
          {step === 0 ? (
            <div className="flex flex-1 flex-col justify-center gap-4">
              <div className="flex flex-col gap-1.5">
                <h1 className="text-lg font-semibold tracking-tight text-foreground">Welcome to m4code</h1>
                <p className="text-sm text-muted-foreground">
                  Run Claude Code, Codex, OpenCode, and Google Antigravity side by side using the CLIs and sign-ins you
                  already have on this machine.
                </p>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                <div className="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3">
                  <Terminal aria-hidden className="size-4 text-muted-foreground" />
                  <span className="text-xs font-medium text-foreground">Coding agents</span>
                  <span className="text-xs text-muted-foreground">Detect installed CLIs and choose which to enable.</span>
                </div>
                <div className="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3">
                  <Wrench aria-hidden className="size-4 text-muted-foreground" />
                  <span className="text-xs font-medium text-foreground">CLI tools</span>
                  <span className="text-xs text-muted-foreground">Check Git, Node.js, GitHub CLI, and editors.</span>
                </div>
                <div className="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3">
                  <Shield aria-hidden className="size-4 text-muted-foreground" />
                  <span className="text-xs font-medium text-foreground">Tailscale access</span>
                  <span className="text-xs text-muted-foreground">Connect from your phone or another desktop privately.</span>
                </div>
              </div>
            </div>
          ) : null}

          {step === 1 ? (
            <div className="flex flex-1 flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <h2 className="text-base font-medium tracking-tight text-foreground">Coding agents</h2>
                  <p className="text-xs text-muted-foreground">
                    {readyHarnessesCount > 0
                      ? `${readyHarnessesCount} ${readyHarnessesCount === 1 ? "agent" : "agents"} ready on this machine. Toggle the ones you want to use.`
                      : "Install and sign in to at least one CLI agent, then recheck."}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleRecheckHarnesses}
                  disabled={recheckingHarnesses}
                  className="shrink-0 gap-1.5"
                >
                  {recheckingHarnesses ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
                  Recheck
                </Button>
              </div>

              <div className="flex flex-col divide-y divide-border rounded-lg border border-border bg-background/50">
                {HARNESSES.map((harnessId) => {
                  const info = harnesses.find((item) => item.harness === harnessId);
                  const enabled = info?.enabled ?? false;
                  const problem = info?.problem ?? null;
                  const ready = info !== undefined && problem === null;
                  const modelsCount = info?.models.length ?? 0;
                  return (
                    <div key={harnessId} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{harnessLabel(harnessId, info)}</span>
                          <StatusBadge
                            ok={ready}
                            warn={info !== undefined && problem !== null && enabled}
                            label={
                              ready
                                ? modelsCount > 0
                                  ? `Ready · ${modelsCount} ${modelsCount === 1 ? "model" : "models"}`
                                  : "Ready"
                                : info !== undefined
                                  ? "Not ready"
                                  : "Checking…"
                            }
                          />
                        </div>
                        {problem ? (
                          <span className="truncate text-xs text-muted-foreground" title={problem}>
                            {problem}
                          </span>
                        ) : null}
                      </div>
                      <Switch
                        aria-label={`Enable ${harnessLabel(harnessId, info)}`}
                        checked={enabled}
                        disabled={busyHarness === harnessId}
                        onCheckedChange={() => handleToggleHarness(harnessId)}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}

          {step === 2 ? (
            <div className="flex flex-1 flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <h2 className="text-base font-medium tracking-tight text-foreground">Tools & environment</h2>
                  <p className="text-xs text-muted-foreground">
                    Local CLIs that power checkpoints, ACP adapters, the GitHub pane, and editor hand-off.
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleRecheckTools}
                  disabled={checksQuery.isFetching}
                  className="shrink-0 gap-1.5"
                >
                  {checksQuery.isFetching ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
                  Recheck
                </Button>
              </div>

              {checksQuery.isLoading ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Spinner />
                  Checking local tools…
                </div>
              ) : checksQuery.isError ? (
                <p role="alert" className="text-xs text-destructive">
                  Could not check tools: {messageOf(checksQuery.error)}
                </p>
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
                                    ? tool.authenticated
                                      ? "Signed in"
                                      : "Installed"
                                    : needsAuth
                                      ? "Not signed in"
                                      : "Not installed"
                                }
                              />
                            </div>
                            {tool.version || tool.detail ? (
                              <span className="truncate font-mono text-[11px] text-muted-foreground">
                                {tool.detail ?? tool.version}
                              </span>
                            ) : null}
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
                        <StatusBadge
                          key={ed.id}
                          ok={ed.available}
                          label={ed.available ? ed.label : `${ed.label} (missing)`}
                        />
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}

          {step === 3 ? (
            <div className="flex flex-1 flex-col gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex flex-col gap-0.5">
                  <h2 className="text-base font-medium tracking-tight text-foreground">Remote access via Tailscale</h2>
                  <p className="text-xs text-muted-foreground">
                    Remote devices connect exclusively over your private Tailscale network — never exposed to the public
                    internet.
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={handleRecheckTools}
                  disabled={checksQuery.isFetching}
                  className="shrink-0 gap-1.5"
                >
                  {checksQuery.isFetching ? <Spinner className="size-3.5" /> : <RefreshCw aria-hidden className="size-3.5" />}
                  Recheck
                </Button>
              </div>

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
                        label={
                          tailscale.installed
                            ? tailscale.connected
                              ? "Connected"
                              : "Disconnected"
                            : "Not installed"
                        }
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
                      <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
                        {tailscale.httpsUrl}
                      </code>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost"
                        aria-label="Copy Tailscale HTTPS URL"
                        onClick={() => copyHttpsUrl(tailscale.httpsUrl!)}
                      >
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
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => openLink("https://login.tailscale.com/admin/dns")}
                            className="gap-1 text-xs"
                          >
                            Admin DNS
                            <ExternalLink aria-hidden className="size-3" />
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            onClick={handleEnableHttps}
                            disabled={enablingHttps}
                            className="gap-1.5 text-xs"
                          >
                            {enablingHttps ? <Spinner className="size-3" /> : <Lock aria-hidden className="size-3" />}
                            Enable HTTPS
                          </Button>
                        </div>
                      </div>
                      {tailscaleError || tailscale.httpsError ? (
                        <p role="alert" className="text-xs text-destructive">
                          {tailscaleError ?? tailscale.httpsError}
                        </p>
                      ) : null}
                    </div>
                  ) : !tailscale.installed ? (
                    <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-background/60 px-3 py-2.5">
                      <span className="text-xs text-muted-foreground">
                        You can skip this for now and enable Tailscale any time in Settings → Devices.
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => openLink("https://tailscale.com/download")}
                        className="shrink-0 gap-1 text-xs"
                      >
                        Get Tailscale
                        <ExternalLink aria-hidden className="size-3" />
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <Separator />

        {/* Footer actions */}
        <div className="flex items-center justify-between gap-2 px-6 py-4">
          {step === 0 ? (
            <Button type="button" variant="ghost" size="sm" onClick={onComplete}>
              Skip setup
            </Button>
          ) : (
            <Button type="button" variant="outline" size="sm" onClick={() => setStep((s) => Math.max(0, s - 1))} className="gap-1.5">
              <ArrowLeft aria-hidden className="size-3.5" />
              Back
            </Button>
          )}

          <div className="flex items-center gap-2">
            {step > 0 && !isLast ? (
              <Button type="button" variant="ghost" size="sm" onClick={onComplete}>
                Skip
              </Button>
            ) : null}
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
    </div>
  );
}
