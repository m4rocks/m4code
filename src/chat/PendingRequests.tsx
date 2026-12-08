import type { PendingRequest } from "@/protocol/PendingRequest";
import { Button } from "@/ui/button";

import { respondApproval } from "./actions";
import { QuestionForm } from "./QuestionForm";

/**
 * A request the agent is blocked on, shown at the end of the timeline where the eye already is. A permission
 * offers each option the harness sent beside its title (the tool it guards is the row just above); a question is
 * a small form.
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
    <div className="flex flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2.5">
      <span className="min-w-0 flex-1 text-sm text-foreground">{request.title}</span>
      <div className="flex flex-wrap items-center justify-end gap-1.5">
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
