import { CircleHelp } from "lucide-react";
import { useState } from "react";

import type { ElicitationField } from "@/protocol/ElicitationField";
import type { PendingRequest } from "@/protocol/PendingRequest";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { Textarea } from "@/ui/textarea";

import { respondQuestion } from "./actions";
import { collectAnswers, type Answer } from "./question.logic";

function toggle(values: string[], value: string): string[] {
  return values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
}

function FieldInput({
  field,
  value,
  onChange,
}: {
  field: ElicitationField;
  value: Answer | undefined;
  onChange: (next: Answer) => void;
}) {
  if (field.kind === "Boolean") {
    return (
      <Switch
        checked={value === true}
        onCheckedChange={(checked) => onChange(checked)}
        aria-label={field.title}
      />
    );
  }
  if (typeof field.kind === "object") {
    return (
      <Input
        type="number"
        step={field.kind.Number.whole ? 1 : "any"}
        value={typeof value === "string" ? value : ""}
        onChange={(event) => onChange(event.currentTarget.value)}
        aria-label={field.title}
        className="h-8 w-40"
      />
    );
  }
  if (field.kind === "Text") {
    return (
      <Textarea
        value={typeof value === "string" ? value : ""}
        onChange={(event) => onChange(event.currentTarget.value)}
        aria-label={field.title}
        placeholder={field.title}
        rows={2}
        className="min-h-9 py-1.5"
      />
    );
  }
  const selected: string[] =
    typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
  const multi = field.kind === "MultiChoice";
  const typed = field.note !== null && typeof value === "string" && !field.options.some((option) => option.value === value) ? value : "";
  return (
    <div className="flex flex-col gap-1.5">
    <div className="flex flex-wrap gap-1" role="group" aria-label={field.title}>
      {field.options.map((option) => {
        const active = selected.includes(option.value);
        return (
          <Button
            key={option.value}
            type="button"
            size="xs"
            variant={active ? "secondary" : "outline"}
            aria-pressed={active}
            title={option.description ?? option.label}
            onClick={() =>
              onChange(multi ? toggle(selected, option.value) : option.value)
            }
            className="max-w-full truncate"
          >
            {option.label}
          </Button>
        );
      })}
    </div>
    {field.note === null ? null : (
      // The agent takes an answer of the user's own for this question; the host files it where the agent asked.
      <Input
        value={typed}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder="Or type your own answer"
        aria-label={`${field.title}: your own answer`}
        className="h-8"
      />
    )}
    </div>
  );
}

/** An ACP form elicitation: one control per field, submitted as answers keyed by field name. */
export function QuestionForm({
  threadId,
  request,
}: {
  threadId: string;
  request: Extract<PendingRequest, { kind: "question" }>;
}) {
  const [answers, setAnswers] = useState<Record<string, Answer>>({});

  const answer = () => {
    void respondQuestion(threadId, request.id, collectAnswers(request.fields, answers));
  };

  return (
    <div className="rounded-lg border border-notice-border bg-notice p-3">
      <div className="mb-2 flex items-center gap-1.5 text-sm font-medium text-foreground">
        <CircleHelp className="size-3.5 shrink-0 text-warning" aria-hidden />
        <span className="min-w-0 flex-1">{request.title}</span>
      </div>
      <div className="flex flex-col gap-2">
        {request.fields.map((field) => (
          <div key={field.field} className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{field.title}</span>
            <FieldInput
              field={field}
              value={answers[field.field]}
              onChange={(next) =>
                setAnswers((current) => ({ ...current, [field.field]: next }))
              }
            />
          </div>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-end gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => void respondQuestion(threadId, request.id, null)}
        >
          Skip
        </Button>
        <Button type="button" size="xs" onClick={answer}>
          Answer
        </Button>
      </div>
    </div>
  );
}
