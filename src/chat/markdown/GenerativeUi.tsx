import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer, schema, useBoundProp } from "@json-render/react";
import { shadcnComponentDefinitions, shadcnComponents } from "@json-render/shadcn";
import { Component, memo, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { z } from "zod";

import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { copyText, notifyFailure, openFile } from "../actions";
import { linkTarget } from "./link.logic";

/**
 * m4code's generative UI catalog: all stock shadcn/ui components from `@json-render/shadcn` (styled via `theme.css`)
 * plus m4code actions so generated UI can open files in the editor, copy snippets, or send a follow-up message back
 * into the active conversation.
 */
export const generativeUiCatalog = defineCatalog(schema, {
  components: shadcnComponentDefinitions,
  actions: {
    send_message: {
      params: z.object({
        text: z.string(),
      }),
      description: "Send a follow-up message into the current m4code session",
    },
    open_file: {
      params: z.object({
        path: z.string(),
      }),
      description: "Open a workspace file (optionally with :line) in m4code's editor pane",
    },
    copy: {
      params: z.object({
        text: z.string(),
      }),
      description: "Copy text to the clipboard",
    },
  },
});

function currentThreadId(): string | null {
  return useSelection.getState().threadId;
}

function currentCwd(): string | null {
  const threadId = currentThreadId();
  return threadId === null ? null : (useAppStore.getState().threads[threadId]?.cwd ?? null);
}

async function handleSendMessage(params?: { text?: string }): Promise<void> {
  if (!params?.text) return;
  const threadId = currentThreadId();
  if (threadId === null) {
    toast.error("No active session");
    return;
  }
  try {
    await api.sendMessage({
      threadId,
      text: params.text,
      attachments: [],
      steer: false,
    });
  } catch (error) {
    notifyFailure("Could not send message", error);
  }
}

async function handleOpenFile(params?: { path?: string }): Promise<void> {
  if (!params?.path) return;
  const target = linkTarget(params.path, currentCwd());
  openFile(target.kind === "file" ? target.path : params.path);
}

async function handleCopy(params?: { text?: string }): Promise<void> {
  if (!params?.text) return;
  copyText(params.text);
  toast.success("Copied");
}

const RESPONSIVE_GRID_COLS: Record<number, string> = {
  1: "grid-cols-1",
  2: "grid-cols-1 @sm:grid-cols-2",
  3: "grid-cols-1 @sm:grid-cols-2 @lg:grid-cols-3",
  4: "grid-cols-1 @sm:grid-cols-2 @xl:grid-cols-4",
  5: "grid-cols-2 @sm:grid-cols-3 @xl:grid-cols-5",
  6: "grid-cols-2 @sm:grid-cols-3 @xl:grid-cols-6",
};

const STACK_GAPS: Record<string, string> = {
  none: "gap-0",
  sm: "gap-2",
  md: "gap-3",
  lg: "gap-4",
  xl: "gap-6",
};

const STACK_ALIGN: Record<string, string> = {
  start: "items-start",
  center: "items-center",
  end: "items-end",
  stretch: "items-stretch",
};

const STACK_JUSTIFY: Record<string, string> = {
  start: "justify-start",
  center: "justify-center",
  end: "justify-end",
  between: "justify-between",
  around: "justify-around",
};

const { registry: generativeUiRegistry } = defineRegistry(generativeUiCatalog, {
  components: {
    ...shadcnComponents,
    // Stock `@json-render/shadcn` Stack defaults vertical stacks to `items-start` without `w-full`, which collapses
    // full-width children (`Progress`, `Grid`, `justify-between` rows) and lets flex children overflow on mobile.
    Stack: ({ props, children }) => {
      const isHorizontal = props.direction === "horizontal";
      const gap = STACK_GAPS[props.gap ?? "md"] ?? "gap-3";
      const align = STACK_ALIGN[props.align ?? (isHorizontal ? "center" : "stretch")] ?? "items-stretch";
      const justify = STACK_JUSTIFY[props.justify ?? ""] ?? "";
      return (
        <div
          className={cn(
            "flex min-w-0",
            isHorizontal ? "flex-row flex-wrap" : "w-full flex-col",
            props.justify === "between" || props.justify === "around" ? "w-full" : "",
            gap,
            align,
            justify,
            props.className,
          )}
        >
          {children}
        </div>
      );
    },
    // Stock `@json-render/shadcn` Grid emits fixed `grid-cols-N`, which squishes 3+ column cards on mobile or narrow
    // split panes. Use container-query breakpoints against the `@container` wrapper in `GenerativeUiBlock`.
    Grid: ({ props, children }) => {
      const n = Math.max(1, Math.min(6, Math.round(props.columns ?? 1)));
      const cols = RESPONSIVE_GRID_COLS[n] ?? "grid-cols-1";
      const gap = STACK_GAPS[props.gap ?? "md"] ?? "gap-3";
      return <div className={cn("grid w-full min-w-0", cols, gap, props.className)}>{children}</div>;
    },
    // Stock ButtonGroup is one `inline-flex` row of joined buttons, so many or long options ran past the block. Let
    // them wrap, each label on as many lines as it needs.
    ButtonGroup: ({ props, bindings, emit }) => {
      const buttons = props.buttons ?? [];
      const [boundSelected, setBoundSelected] = useBoundProp<string>(props.selected ?? undefined, bindings?.selected);
      const [localValue, setLocalValue] = useState(buttons[0]?.value ?? "");
      const isBound = !!bindings?.selected;
      const value = isBound ? (boundSelected ?? "") : localValue;
      const setValue = isBound ? setBoundSelected : setLocalValue;
      return (
        <div className="flex max-w-full min-w-0 flex-wrap overflow-hidden rounded-md border border-border">
          {buttons.map((btn, i) => (
            <button
              key={btn.value}
              type="button"
              className={cn(
                "min-w-0 px-3 py-1.5 text-center text-sm transition-colors",
                value === btn.value ? "bg-primary text-primary-foreground" : "bg-background hover:bg-muted",
                i > 0 && "border-l border-border",
              )}
              onClick={() => {
                setValue(btn.value);
                emit("change");
              }}
            >
              {btn.label}
            </button>
          ))}
        </div>
      );
    },
  },
  actions: {
    send_message: handleSendMessage,
    open_file: handleOpenFile,
    copy: handleCopy,
  },
});

const ACTION_HANDLERS = {
  send_message: (params: Record<string, unknown>) =>
    handleSendMessage({ text: typeof params.text === "string" ? params.text : undefined }),
  open_file: (params: Record<string, unknown>) =>
    handleOpenFile({ path: typeof params.path === "string" ? params.path : undefined }),
  copy: (params: Record<string, unknown>) =>
    handleCopy({ text: typeof params.text === "string" ? params.text : undefined }),
};

interface BoundaryState {
  failed: boolean;
}

class GenerativeUiBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { failed: false };

  static getDerivedStateFromError(): BoundaryState {
    return { failed: true };
  }

  override render() {
    if (this.state.failed) return this.props.fallback;
    return this.props.children;
  }
}

export function GenerativeUiStreaming() {
  return (
    <div
      role="status"
      aria-label="Rendering UI"
      className="my-4 flex items-center gap-2 rounded-lg bg-card px-3.5 py-2.5 text-[13px] text-muted-foreground"
    >
      <span className="shimmer">Drawing UI…</span>
    </div>
  );
}

export const GenerativeUiBlock = memo(function GenerativeUiBlock({
  spec,
  streaming,
  fallback,
}: {
  spec: Spec;
  streaming: boolean;
  fallback: ReactNode;
}) {
  const initialState = useMemo(() => spec.state ?? {}, [spec.state]);

  return (
    <GenerativeUiBoundary fallback={fallback}>
      <div
        data-generative-ui
        className="@container my-4 w-full min-w-0 max-w-full text-[14px] leading-normal text-foreground [&_[data-slot=card]]:min-w-0 [&_[data-slot=card-content]]:min-w-0 [&_[data-slot=table-container]]:w-full [&_[data-slot=table-container]]:max-w-full [&_[data-slot=table-container]]:overflow-x-auto [&_[data-slot=tabs-list]]:max-w-full [&_[data-slot=tabs-list]]:overflow-x-auto"
      >
        <JSONUIProvider registry={generativeUiRegistry} initialState={initialState} handlers={ACTION_HANDLERS}>
          <Renderer spec={spec} registry={generativeUiRegistry} loading={streaming} />
        </JSONUIProvider>
      </div>
    </GenerativeUiBoundary>
  );
});
