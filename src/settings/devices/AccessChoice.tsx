import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { cn } from "@/lib/utils";
import { hostIsHeadless } from "@/pairing/pairing";
import type { NetworkAccess } from "@/protocol/NetworkMember";
import { useAccessOf } from "@/runtime/network";
import type { EnvironmentState } from "@/runtime/store";
import { Badge } from "@/ui/badge";

export const ACCESS_LABELS: Record<NetworkAccess, string> = {
  full: "Full access",
  controlled: "Controlled only",
};

const ACCESS_DESCRIPTIONS: Record<NetworkAccess, string> = {
  full: "It can use and control all your computers.",
  controlled: "You can use it, but it cannot reach your other computers.",
};

const DESCRIPTOR_DEBOUNCE_MS = 300;

export interface AccessOption {
  value: NetworkAccess;
  label: string;
  description?: string;
}

/** Native radio cards: arrow keys move between the choices and the whole card is the target. */
export function AccessRadioGroup({
  legend,
  hideLegend = false,
  value,
  onChange,
  options,
  disabled = false,
}: {
  legend: ReactNode;
  /** The dialog around it already asks the question; the group keeps its name for a screen reader. */
  hideLegend?: boolean;
  value: NetworkAccess;
  onChange: (value: NetworkAccess) => void;
  options: readonly AccessOption[];
  disabled?: boolean;
}) {
  const name = useId();
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" disabled={disabled}>
      <legend className={hideLegend ? "sr-only" : "mb-2 text-[13px] font-medium text-foreground"}>{legend}</legend>
      <div className="flex flex-col gap-1.5">
        {options.map((option) => {
          const active = option.value === value;
          return (
            <label
              key={option.value}
              className={cn(
                "flex cursor-pointer items-start gap-2.5 rounded-lg bg-card px-3 py-2.5 text-left transition-colors",
                active ? "ring-1 ring-primary/50" : "hover:bg-row-hover",
                disabled && "cursor-not-allowed opacity-60",
              )}
            >
              <input
                type="radio"
                name={name}
                value={option.value}
                aria-label={option.label}
                aria-describedby={option.description === undefined ? undefined : `${name}-${option.value}`}
                checked={active}
                disabled={disabled}
                onChange={() => onChange(option.value)}
                onClick={() => {
                  if (active) onChange(option.value);
                }}
                className="mt-0.5 size-4 shrink-0 accent-primary"
              />
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-foreground">{option.label}</span>
                {option.description !== undefined && (
                  <span id={`${name}-${option.value}`} className="mt-0.5 block text-[12.5px] leading-relaxed text-muted-foreground">
                    {option.description}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** The question asked before a computer joins the network, or its access changes. */
export function NetworkAccessQuestion({
  legend,
  hideLegend = false,
  value,
  onChange,
  disabled = false,
}: {
  legend: ReactNode;
  /** The dialog around it already asks the question; the group keeps its name for a screen reader. */
  hideLegend?: boolean;
  value: NetworkAccess;
  onChange: (value: NetworkAccess) => void;
  disabled?: boolean;
}) {
  return (
    <AccessRadioGroup
      legend={legend}
      hideLegend={hideLegend}
      value={value}
      onChange={onChange}
      disabled={disabled}
      options={[
        { value: "full", label: ACCESS_LABELS.full, description: ACCESS_DESCRIPTIONS.full },
        { value: "controlled", label: ACCESS_LABELS.controlled, description: ACCESS_DESCRIPTIONS.controlled },
      ]}
    />
  );
}

function linkedIds(startId: string, environments: Record<string, EnvironmentState>): Set<string> {
  const ids = new Set<string>([startId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const env of Object.values(environments)) {
      if (!ids.has(env.id)) continue;
      for (const peer of env.peers) {
        if (peer.linked && !ids.has(peer.hostId)) {
          ids.add(peer.hostId);
          changed = true;
        }
      }
    }
    for (const env of Object.values(environments)) {
      if (ids.has(env.id)) continue;
      if (env.peers.some((peer) => peer.linked && ids.has(peer.hostId))) {
        ids.add(env.id);
        changed = true;
      }
    }
  }
  return ids;
}

/** The warning shown before two networks that each have linked computers are merged. */
export function networkMergeNotice(
  environments: Record<string, EnvironmentState>,
  firstId: string,
  secondId: string,
): string | null {
  const first = linkedIds(firstId, environments).size;
  const second = linkedIds(secondId, environments).size;
  if (first <= 1 || second <= 1) return null;
  return `This merges two networks: ${first} and ${second} computers. Shared settings and skills merge too, newest first.`;
}

export function HostAccessBadge({ hostId }: { hostId: string }) {
  const access = useAccessOf(hostId);
  if (access !== "controlled") return null;
  return (
    <Badge variant="secondary" className="h-4 px-1.5 text-[12px]">
      {ACCESS_LABELS.controlled}
    </Badge>
  );
}

/**
 * Access for a host the user is about to add. Defaults to Full access, asks the public descriptor once the address is
 * complete and never replaces a choice the user already made.
 */
export function useAccessPreset({
  address,
  initialHeadless = false,
}: {
  address: string | null;
  initialHeadless?: boolean;
}) {
  const [access, setAccess] = useState<NetworkAccess>(initialHeadless ? "controlled" : "full");
  const [headless, setHeadless] = useState(initialHeadless);
  const touched = useRef(false);
  const request = useRef(0);

  useEffect(() => {
    if (address === null) return;
    const current = ++request.current;
    const timer = window.setTimeout(() => {
      void hostIsHeadless(address).then((answer) => {
        if (current !== request.current || answer === null) return;
        setHeadless(answer);
        if (touched.current) return;
        setAccess(answer ? "controlled" : "full");
      });
    }, DESCRIPTOR_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      request.current += 1;
    };
  }, [address]);

  return {
    access,
    headless,
    chooseAccess: (next: NetworkAccess) => {
      touched.current = true;
      setAccess(next);
    },
  };
}
