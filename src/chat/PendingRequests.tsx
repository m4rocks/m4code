import { ShieldQuestion } from "lucide-react";

import type { PendingRequest } from "@/protocol/PendingRequest";
import { Button } from "@/ui/button";

import { respondApproval } from "./actions";
import { QuestionForm } from "./QuestionForm";
import { ToolCallSummary } from "./ToolCallRow";

/**
 * A request the agent is blocked on, shown at the end of the timeline where the eye already is. A permission
 * offers each option the harness sent; a question is a small form.
 */

function isReject(kind: string): boolean {
  return kind.startsWith("reject");
}

export function PendingRequestRow({
  threadId,
  request,
}: {
  threadId: string;
  request: PendingRequest;
}) {
  if (request.kind === "question") {
    return <QuestionForm threadId={threadId} request={request} />;
  }

  const hasRejectOption = request.options.some((option) => isReject(option.kind));
  return (
    <div className="rounded-lg border border-notice-border bg-notice p-3">
      <div className="mb-1.5 flex items-center gap-1.5 text-sm font-medium text-foreground">
        <ShieldQuestion className="size-3.5 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 flex-1">{request.title}</span>
      </div>
      {request.tool ? <ToolCallSummary call={request.tool} /> : null}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5">
        {request.options.map((option, index) => (
          <Button
            key={option.id}
            type="button"
            size="xs"
            variant={index === 0 && !isReject(option.kind) ? "default" : "outline"}
            onClick={() => void respondApproval(threadId, request.id, option.id)}
          >
            {option.name}
          </Button>
        ))}
        {hasRejectOption ? null : (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void respondApproval(threadId, request.id, null)}
          >
            Reject
          </Button>
        )}
      </div>
    </div>
  );
}
