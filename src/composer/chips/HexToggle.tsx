import { HexLogo } from "@/components/HexLogo";
import { BOX_BUTTON } from "@/composer/boxButton";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/runtime/store";
import { settingText } from "@/settings/settings.logic";
import { writeSetting } from "@/settings/writer";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/ui/tooltip";

/**
 * Has the host send each finished Hex capture to this session. The host holds one session id, so turning it on here
 * turns it off wherever else it was. Shown only while the session's own host is connected and has Hex.
 */
export function HexToggle({ threadId, hostId }: { threadId: string; hostId: string }) {
  const available = useAppStore((s) => {
    const env = s.environments[hostId];
    return env?.status === "open" && env.welcome?.host.capabilities.includes("hex-annotate") === true;
  });
  // The owning host's own settings, never the primary's: a session id means nothing on another computer.
  const holder = useAppStore((s) => settingText(s.environments[hostId]?.settings ?? null, "hex_session"));
  const holderTitle = useAppStore((s) => (s.environments[hostId]?.threads[holder] ?? s.threads[holder])?.title);
  if (!available) return null;
  const on = holder === threadId;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label="Send Hex annotations to this session"
          aria-pressed={on}
          onClick={() => writeSetting("hex_session", on ? null : threadId, hostId)}
          // Tinted when on, as hovering already fills the square, so a click shows at once under the pointer.
          className={cn(BOX_BUTTON, "rounded-md text-muted-foreground hover:bg-row-hover hover:text-foreground aria-pressed:bg-info/10 aria-pressed:text-info aria-pressed:hover:bg-info/15")}
        >
          <HexLogo className="size-5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">
        {on ? (
          "Hex annotations are sent to this session. Click to stop"
        ) : holderTitle ? (
          <>
            Hex annotations go to "<span className="inline-block max-w-40 truncate align-bottom">{holderTitle}</span>". Click to send them here instead
          </>
        ) : (
          "Automatically send Hex annotations to this session"
        )}
      </TooltipContent>
    </Tooltip>
  );
}
