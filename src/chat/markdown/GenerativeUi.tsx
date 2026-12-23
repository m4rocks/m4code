import { defineCatalog, type Spec } from "@json-render/core";
import { defineRegistry, JSONUIProvider, Renderer, schema, useBoundProp } from "@json-render/react";
import { shadcnComponentDefinitions, shadcnComponents } from "@json-render/shadcn";
import { Component, memo, useContext, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { cn } from "@/lib/utils";

import { copyText, InThread, linkBase, openFile } from "../actions";
import { DrawingUi } from "../parts";
import { isFollowUpOnlySpec, parseGenerativeUiSpec, stripSendMessageButtons } from "./generativeUi.logic";
import { linkTarget } from "./link.logic";
import { DATA_IMAGE, MarkdownImage } from "./MarkdownImage";

/** All stock shadcn/ui components from `@json-render/shadcn`, styled via `theme.css`. */
const catalog = defineCatalog(schema, { components: shadcnComponentDefinitions, actions: {} });

/** m4code's own actions, so generated UI can open files (optionally with `:line`) in the editor or copy snippets. */
const actionHandlers = (threadId: string | null) => ({
  open_file: ({ path }: Record<string, unknown>) => {
    if (typeof path !== "string" || path === "") return;
    const { cwd, hostId } = linkBase(threadId);
    const target = linkTarget(path, cwd);
    openFile(target.kind === "file" ? target.path : path, hostId);
  },
  copy: ({ text }: Record<string, unknown>) => {
    if (typeof text !== "string" || text === "") return;
    copyText(text);
    toast.success("Copied");
  },
});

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

const { registry } = defineRegistry(catalog, {
  components: {
    ...shadcnComponents,
    // The stock ones load a web address at once, which tells its site that this was read and what the agent put in it.
    // An image asks first, as one in a reply does; an avatar is too small to ask and shows its initials.
    Image: (context) => (context.props.src ? <MarkdownImage src={context.props.src} alt={context.props.alt ?? ""} /> : shadcnComponents.Image(context)),
    Avatar: (context) => {
      const { src } = context.props;
      return shadcnComponents.Avatar({ ...context, props: { ...context.props, src: src && DATA_IMAGE.test(src) ? src : null } });
    },
    // Stock `@json-render/shadcn` Stack defaults vertical stacks to `items-start` without `w-full`, which collapses
    // full-width children (`Progress`, `Grid`, `justify-between` rows) and lets flex children overflow on mobile.
    Stack: ({ props, children }) => {
      const isHorizontal = props.direction === "horizontal";
      return (
        <div
          className={cn(
            "flex min-w-0",
            isHorizontal ? "flex-row flex-wrap" : "w-full flex-col",
            props.justify === "between" || props.justify === "around" ? "w-full" : "",
            STACK_GAPS[props.gap ?? "md"] ?? "gap-3",
            STACK_ALIGN[props.align ?? (isHorizontal ? "center" : "stretch")] ?? "items-stretch",
            STACK_JUSTIFY[props.justify ?? ""],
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
});

class GenerativeUiBoundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

/** A `json-render` fence as the UI it describes, or `fallback` when it describes none. */
export const GenerativeUi = memo(function GenerativeUi({ code, fallback }: { code: string; fallback: ReactNode }) {
  const parsed = parseGenerativeUiSpec(code);
  if (parsed.kind === "streaming") return <DrawingUi />;
  if (parsed.kind === "invalid") return fallback;
  if (isFollowUpOnlySpec(parsed.spec)) return null;
  return <GenerativeUiBlock spec={stripSendMessageButtons(parsed.spec)} streaming={parsed.streaming} fallback={fallback} />;
});

function GenerativeUiBlock({ spec, streaming, fallback }: { spec: Spec; streaming: boolean; fallback: ReactNode }) {
  const initialState = useMemo(() => spec.state ?? {}, [spec.state]);
  const threadId = useContext(InThread);
  const handlers = useMemo(() => actionHandlers(threadId), [threadId]);

  return (
    <GenerativeUiBoundary fallback={fallback}>
      <div
        data-generative-ui
        className="@container my-4 w-full min-w-0 max-w-full text-[14px] leading-normal text-foreground [&_[data-slot=card]]:min-w-0 [&_[data-slot=card-content]]:min-w-0 [&_[data-slot=table-container]]:w-full [&_[data-slot=table-container]]:max-w-full [&_[data-slot=table-container]]:overflow-x-auto [&_[data-slot=tabs-list]]:max-w-full [&_[data-slot=tabs-list]]:overflow-x-auto"
      >
        <JSONUIProvider registry={registry} initialState={initialState} handlers={handlers}>
          <Renderer spec={spec} registry={registry} loading={streaming} />
        </JSONUIProvider>
      </div>
    </GenerativeUiBoundary>
  );
}
