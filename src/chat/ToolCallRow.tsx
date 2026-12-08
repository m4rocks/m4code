import {
  Ban,
  Brain,
  Check,
  CircleAlert,
  CircleSlash,
  LoaderCircle,
  Terminal,
} from "lucide-react";
import { cn } from "@/lib/utils";
import type { ToolCall } from "@/protocol/ToolCall";
import type { ToolContent } from "@/protocol/ToolContent";

import { openFile } from "./actions";
import { ChatMarkdown } from "./ChatMarkdown";
import { DiffView } from "./DiffView";
import { formatToolDuration } from "./format.logic";
import { toolAction, toolLocations, toolOutput, toolCallIsLive } from "./timeline.logic";
import { WorkLogCode } from "./WorkLog";

/** One tool call: a single line, and the command, output, diff or files it touched once opened. */

function ToolKindIcon({ kind }: { kind: string }) {
  switch (toolAction(kind)) {
    case "execute":
      return <Terminal className="size-3.5" aria-hidden />;
    case "think":
      return <Brain className="size-3.5" aria-hidden />;
    default:
      return <CircleSlash className="size-3.5" aria-hidden />;
  }
}

function ToolStatusIcon({ call }: { call: ToolCall }) {
  if (toolCallIsLive(call)) {
    return <LoaderCircle className="size-3 shrink-0 animate-spin text-muted-foreground" aria-hidden />;
  }
  if (call.status === "Failed") {
    return <CircleAlert className="size-3 shrink-0 text-destructive" aria-hidden />;
  }
  if (call.status === "Ended") {
    return <Ban className="size-3 shrink-0 text-subtle-foreground" aria-hidden />;
  }
  if (call.status === "Done") {
    return <Check className="size-3 shrink-0 text-success" aria-hidden />;
  }
  return null;
}

function ContentPart({ part }: { part: ToolContent }) {
  if ("Image" in part) {
    return (
      <img
        src={`data:${part.Image.mime};base64,${part.Image.data}`}
        alt=""
        className="max-h-72 max-w-full rounded-md border border-border/60"
      />
    );
  }
  if ("Diff" in part) {
    return <DiffView path={part.Diff.path} before={part.Diff.old} after={part.Diff.new} />;
  }
  return <ChatMarkdown text={part.Text} />;
}

/** The call's own line: icon, title, cost, status. Shared with the permission request that guards it. */
export function ToolCallLine({ call }: { call: ToolCall }) {
  const elapsed = formatToolDuration(call.details?.elapsed_ms ?? null);
  return (
    <>
      <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
        <ToolKindIcon kind={call.kind} />
      </span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate text-left",
          call.status === "Failed" ? "text-destructive" : "text-foreground/85",
        )}
      >
        {call.title}
      </span>
      {call.subagent ? (
        <span className="shrink-0 rounded-full border border-border px-1.5 text-xs text-muted-foreground">
          {call.subagent}
        </span>
      ) : null}
      {elapsed ? (
        <span className="shrink-0 font-mono text-xs text-subtle-foreground tabular-nums">
          {elapsed}
        </span>
      ) : null}
      <ToolStatusIcon call={call} />
    </>
  );
}

export function ToolCallRow({ call }: { call: ToolCall }) {
  const details = call.details;
  const output = toolOutput(call);
  const command = details?.command ?? null;
  const request = details?.request ?? null;
  const response = details?.response ?? null;
  const locations = toolLocations(call);
  const hasBody =
    command !== null ||
    output !== null ||
    request !== null ||
    response !== null ||
    call.content.length > 0 ||
    locations.length > 0;

  if (!hasBody) {
    return (
      <div className="flex min-w-0 items-center gap-1.5 px-1 py-0.5 text-sm">
        <ToolCallLine call={call} />
      </div>
    );
  }

  return (
    <details className="group/tool min-w-0">
      <summary className="flex min-w-0 cursor-pointer list-none items-center gap-1.5 rounded-md px-1 py-0.5 text-sm transition-colors hover:bg-row-hover [&::-webkit-details-marker]:hidden">
        <ToolCallLine call={call} />
      </summary>
      <div className="ms-6 flex min-w-0 flex-col gap-1.5 pt-1 pb-1.5">
        {command ? <WorkLogCode text={`$ ${command}`} /> : null}
        {output ? (
          <WorkLogCode
            text={output}
            tone={call.status === "Failed" ? "failed" : "default"}
            maxHeight="18rem"
          />
        ) : null}
        {request ? <WorkLogCode text={request} maxHeight="10rem" /> : null}
        {response ? <WorkLogCode text={response} maxHeight="12rem" /> : null}
        {call.content.map((part, index) => (
          <ContentPart key={index} part={part} />
        ))}
        {locations.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {locations.map(({ path, line: at }) => (
              <button
                key={`${path}:${at ?? ""}`}
                type="button"
                onClick={() => openFile(path)}
                title={`Open ${path}`}
                className="max-w-full truncate rounded border border-border/60 bg-muted/50 px-1.5 py-0.5 font-mono text-xs text-muted-foreground transition-colors hover:text-foreground"
              >
                {at === null ? path : `${path}:${at}`}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}

/** The one-line version, for a permission request that shows the call it guards. */
export function ToolCallSummary({ call }: { call: ToolCall }) {
  return (
    <div className="flex min-w-0 items-center gap-1.5 rounded-md bg-muted/40 px-1 py-0.5 text-sm">
      <ToolCallLine call={call} />
    </div>
  );
}
