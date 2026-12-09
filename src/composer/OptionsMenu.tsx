import { ChevronDown, Paperclip } from "lucide-react";
import { useState } from "react";

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/ui/dropdown-menu";

/** One setting with a fixed set of values: a submenu of radio items in the composer's options menu. */
export interface Picker {
  id: string;
  label: string;
  value: string;
  /** The current value's name, shown beside the submenu and, when `inSummary`, on the button. */
  current: string;
  choices: Array<{ value: string; label: string; detail?: string; disabled?: boolean }>;
  onPick: (value: string) => void;
  inSummary?: boolean;
  disabled?: boolean;
  /** Shown in the submenu when there is nothing to choose. */
  empty?: string;
}

export interface Toggle {
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * The composer's one settings button. Everything a message or a new session can be configured with sits in its
 * menu, so the box itself carries only the field, this button and send.
 */
export function OptionsMenu({
  pickers,
  toggles = [],
  onAttach,
  disabled = false,
}: {
  pickers: Picker[];
  toggles?: Toggle[];
  onAttach: () => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const summary = pickers
    .filter((picker) => picker.inSummary)
    .map((picker) => picker.current)
    .join(" · ");

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Session options: ${summary}`}
          className="inline-flex h-7 min-w-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-accent data-[state=open]:text-foreground"
        >
          <span className="truncate">{summary || "Options"}</span>
          <ChevronDown className="size-3.5 shrink-0 opacity-60" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="w-56">
        {pickers.map((picker) => (
          <DropdownMenuSub key={picker.id}>
            <DropdownMenuSubTrigger disabled={picker.disabled} className="text-xs">
              <span className="text-muted-foreground">{picker.label}</span>
              <span className="min-w-0 flex-1 truncate ps-3 text-right">{picker.current}</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-80 w-64 overflow-y-auto">
              <DropdownMenuRadioGroup value={picker.value} onValueChange={picker.onPick}>
                {picker.choices.map((choice) => (
                  <DropdownMenuRadioItem
                    key={choice.value}
                    value={choice.value}
                    disabled={choice.disabled}
                    className="items-start text-xs"
                  >
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="truncate">{choice.label}</span>
                      {choice.detail ? <span className="text-muted-foreground">{choice.detail}</span> : null}
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
              {picker.choices.length === 0 ? (
                <div className="px-2 py-1.5 text-xs text-muted-foreground">{picker.empty ?? "Nothing to pick."}</div>
              ) : null}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        ))}
        {toggles.length > 0 ? <DropdownMenuSeparator /> : null}
        {toggles.map((toggle) => (
          <DropdownMenuCheckboxItem
            key={toggle.id}
            checked={toggle.checked}
            disabled={toggle.disabled}
            onCheckedChange={(checked) => toggle.onChange(checked === true)}
            onSelect={(event) => event.preventDefault()}
            className="text-xs"
          >
            {toggle.label}
          </DropdownMenuCheckboxItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="text-xs"
          onSelect={(event) => {
            // The picker must open inside the click itself, and before the menu unmounts, or the browser refuses it.
            event.preventDefault();
            onAttach();
            setOpen(false);
          }}
        >
          <Paperclip aria-hidden="true" />
          Attach files
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
