import { ChevronDown, Sparkles } from "lucide-react";

import { ComposerChip } from "@/components/ComposerChip";
import { Checkbox } from "@/ui/checkbox";
import { Label } from "@/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

export type SessionRoute = { role: string | null; reason: string; hint?: { role: string; complexity: string } };

/** In a routed session: the role Auto picked, with its reasons a click away. */
export function RouteChip({ route, strict, override, onOverride }: {
  route: SessionRoute & { role: string };
  strict: boolean;
  override: boolean;
  onOverride: (next: boolean) => void;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <ComposerChip tone="ghost" aria-label={`Auto role: ${route.role}. Show why`} className="max-md:px-0">
          <Sparkles aria-hidden className="size-[15px] text-muted-foreground max-md:size-[18px]" />
          <span className="max-w-40 truncate max-md:hidden">{route.role}</span>
          <ChevronDown aria-hidden className="size-[13px] text-subtle-foreground max-md:hidden" />
        </ComposerChip>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className="flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-2 text-sm">
        <p className="font-medium">Why Auto picked {route.role}</p>
        <p className="text-muted-foreground">{route.reason}</p>
        {route.hint ? <p className="text-xs text-muted-foreground">Suggested next: {route.hint.role}, {route.hint.complexity} complexity</p> : null}
        {strict ? <div className="flex items-center gap-2 border-t border-border pt-2">
          <Checkbox id="route-override" checked={override} onCheckedChange={(v) => onOverride(v === true)} />
          <Label htmlFor="route-override" className="font-normal">Override reserve for the next message</Label>
        </div> : null}
      </PopoverContent>
    </Popover>
  );
}
