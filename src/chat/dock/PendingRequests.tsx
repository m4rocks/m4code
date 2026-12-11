import { Check } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";
import type { ElicitationField } from "@/protocol/ElicitationField";
import type { PendingRequest } from "@/protocol/PendingRequest";
import { Input } from "@/ui/input";
import { Switch } from "@/ui/switch";
import { Textarea } from "@/ui/textarea";

import { respondApproval, respondQuestion } from "../actions";
import { collectAnswers, type Answer } from "./question.logic";
import { Kbd } from "@/ui/kbd";

/**
 * What the agent is blocked on, in the old app's question card: a semibold title, a "{n} more requests" counter,
 * numbered option rows (a checkbox when several can be chosen, a keycap when a key picks it), a footer of keycap
 * hints and a Submit button. Approvals and elicitations share the card; a typed field keeps its own control.
 *
 * The keys work the way the old app's chat scope did: 1-9 picks, Enter submits, Esc declines. They are ignored while
 * a text field has focus, so typing an answer never answers twice.
 */

function isReject(kind: string): boolean {
  return kind.startsWith("reject");
}

function isChoice(field: ElicitationField): boolean {
  return field.kind === "Choice" || field.kind === "MultiChoice";
}

/** One tally of what the card holds selected, across every field. */
function chosenCount(fields: ElicitationField[], answers: Record<string, Answer>): number {
  return fields.reduce((total, field) => {
    const value = answers[field.field];
    if (Array.isArray(value)) return total + value.length;
    if (typeof value === "string" && value !== "") return total + 1;
    return total;
  }, 0);
}

function Hints({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-[6px] text-[12.5px] text-subtle-foreground">
      {children}
    </div>
  );
}

function OptionRow({
  index,
  title,
  description,
  checked,
  multi,
  onChoose,
}: {
  index: number;
  title: string;
  description?: string | null;
  checked: boolean;
  multi: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      onClick={onChoose}
      className={cn(
        "flex w-full items-start gap-[8px] rounded-[6px] border px-[10px] py-[8px] text-left outline-none transition-colors",
        "hover:bg-accent focus-visible:bg-accent",
        checked ? "border-ring bg-row-active" : "border-panel-border bg-background",
      )}
    >
      {multi ? (
        <span
          className={cn(
            "mt-[2px] flex size-[13px] shrink-0 items-center justify-center rounded-[3px] border",
            checked ? "border-ring bg-primary text-primary-foreground" : "border-panel-border",
          )}
          aria-hidden
        >
          {checked ? <Check className="size-[10px]" /> : null}
        </span>
      ) : null}
      <span className="pt-[1px]">
        <Kbd>{String(index + 1)}</Kbd>
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <span className="text-[13.5px] font-medium text-foreground">{title}</span>
        {description ? (
          <span className="text-[12.5px] text-muted-foreground">{description}</span>
        ) : null}
      </span>
    </button>
  );
}

function SubmitButton({
  count,
  disabled,
  onClick,
}: {
  count: number;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex h-[26px] shrink-0 items-center gap-[6px] rounded-[6px] border border-primary bg-primary px-[10px] text-[13px] font-medium text-primary-foreground outline-none hover:bg-primary-hover disabled:pointer-events-none disabled:opacity-50"
    >
      <Check className="size-[13px]" aria-hidden />
      {count === 0 ? "Submit" : `Submit (${count})`}
    </button>
  );
}

/** An elicitation field that is not a choice list: a line, a number, a paragraph or a switch. */
function FieldControl({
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
        className="h-[28px] w-40 text-[13.5px]"
      />
    );
  }
  return (
    <Textarea
      value={typeof value === "string" ? value : ""}
      onChange={(event) => onChange(event.currentTarget.value)}
      aria-label={field.title}
      placeholder={field.title}
      rows={2}
      className="min-h-[34px] py-[6px] text-[13.5px]"
    />
  );
}

export function PendingRequestCard({
  threadId,
  requests,
}: {
  threadId: string;
  requests: PendingRequest[];
}) {
  const request = requests[0];
  // Answers belong to one request: when the agent moves on to the next one, the card starts empty again.
  const [draft, setDraft] = useState<{ id: string | null; answers: Record<string, Answer> }>({
    id: request?.id ?? null,
    answers: {},
  });
  if (draft.id !== (request?.id ?? null)) setDraft({ id: request?.id ?? null, answers: {} });
  const answers = draft.answers;
  const setAnswers = (update: (current: Record<string, Answer>) => Record<string, Answer>) =>
    setDraft((current) => ({ id: current.id, answers: update(current.answers) }));

  const choices =
    request.kind === "permission"
      ? request.options.map((option) => ({
          id: option.id,
          name: option.name,
          description: null as string | null,
          kind: option.kind,
        }))
      : [];
  const fields = request.kind === "question" ? request.fields : [];
  const choiceFields = fields.filter(isChoice);
  const plainFields = fields.filter((field) => !isChoice(field));
  const multi = choiceFields.some((field) => field.kind === "MultiChoice");

  /** Every option the card offers, in key order: permissions first, then each question's options. */
  const numbered: { field: string | null; value: string }[] = [
    ...choices.map((choice) => ({ field: null, value: choice.id })),
    ...choiceFields.flatMap((field) =>
      field.options.map((option) => ({ field: field.field, value: option.value })),
    ),
  ];

  const decline = () => {
    if (request.kind === "permission") void respondApproval(threadId, request.id, null);
    else void respondQuestion(threadId, request.id, null);
  };

  const submit = () => {
    if (request.kind === "permission") {
      const picked = choices.find((choice) => !isReject(choice.kind))?.id ?? choices[0]?.id;
      if (picked !== undefined) void respondApproval(threadId, request.id, picked);
      return;
    }
    void respondQuestion(threadId, request.id, collectAnswers(fields, answers));
  };

  const choose = (field: ElicitationField, value: string) => {
    setAnswers((current) => {
      if (field.kind !== "MultiChoice") return { ...current, [field.field]: value };
      const existing = Array.isArray(current[field.field]) ? (current[field.field] as string[]) : [];
      return {
        ...current,
        [field.field]: existing.includes(value)
          ? existing.filter((item) => item !== value)
          : [...existing, value],
      };
    });
  };

  const latestKeyRef = useRef({
    request,
    threadId,
    numbered,
    choiceFields,
    multi,
    decline,
    submit,
    choose,
  });
  useEffect(() => {
    latestKeyRef.current = {
      request,
      threadId,
      numbered,
      choiceFields,
      multi,
      decline,
      submit,
      choose,
    };
  });

  // Digits, Enter and Esc, as the old app's chat scope handled them; a focused field keeps its own keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const current = latestKeyRef.current;
      if (!current.request) return;
      const target = event.target as HTMLElement | null;
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === "Escape") {
        event.preventDefault();
        current.decline();
        return;
      }
      if (/^[1-9]$/.test(event.key)) {
        const picked = current.numbered[Number(event.key) - 1];
        if (!picked) return;
        event.preventDefault();
        if (picked.field === null) {
          void respondApproval(current.threadId, current.request.id, picked.value);
          return;
        }
        const field = current.choiceFields.find((entry) => entry.field === picked.field);
        if (field) current.choose(field, picked.value);
        return;
      }
      if (event.key === "Enter" && current.request.kind === "question" && current.multi) {
        event.preventDefault();
        current.submit();
      }
    };
    // Capture phase: the old app declined a pending question before Escape reached the turn that queued it.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  if (!request) return null;

  const selected = chosenCount(choiceFields, answers);
  const typed = plainFields.filter((field) => {
    const value = answers[field.field];
    return typeof value === "boolean" ? true : typeof value === "string" && value.trim() !== "";
  }).length;

  // A one-question form often names its field with the question itself (m4code's own ask tools always do); the card's
  // title already says it.
  const repeatsTitle = (label: string) => label.trim() === request.title.trim();

  return (
    <div className="flex w-full flex-col gap-[8px] rounded-[8px] border border-info/40 bg-card bg-linear-to-b from-info/8 to-transparent px-[12px] pt-[10px] pb-[8px]">
      <div className="flex flex-col gap-[4px]">
        <p className="text-[14px] font-semibold text-foreground">{request.title}</p>
        {requests.length > 1 ? (
          <p className="text-[12.5px] text-muted-foreground">
            {`${requests.length - 1} more requests`}
          </p>
        ) : null}
      </div>

      {choices.length > 0 ? (
        <div className="max-h-[240px] overflow-y-auto">
          <div className="flex flex-col gap-[6px]">
            {choices.map((choice, index) => (
              <OptionRow
                key={choice.id}
                index={index}
                title={choice.name}
                checked={false}
                multi={false}
                onChoose={() => void respondApproval(threadId, request.id, choice.id)}
              />
            ))}
          </div>
        </div>
      ) : null}

      {choiceFields.length > 0 ? (
        <div className="max-h-[240px] overflow-y-auto">
          <div className="flex flex-col gap-[10px]">
            {choiceFields.map((field) => {
              const base = numbered.findIndex((entry) => entry.field === field.field);
              const value = answers[field.field];
              return (
                <div key={field.field} className="flex flex-col gap-[6px]">
                  {repeatsTitle(field.title) ? null : (
                    <span className="text-[12.5px] text-muted-foreground">{field.title}</span>
                  )}
                  {field.options.map((option, index) => (
                    <OptionRow
                      key={option.value}
                      index={base + index}
                      title={option.label}
                      description={option.description}
                      checked={
                        Array.isArray(value)
                          ? value.includes(option.value)
                          : value === option.value
                      }
                      multi={field.kind === "MultiChoice"}
                      onChoose={() => choose(field, option.value)}
                    />
                  ))}
                  {field.note === null ? null : (
                    // The host keeps a typed answer in the note's own field, so the choice above stays a choice.
                    <Input
                      value={
                        typeof answers[field.note.field] === "string"
                          ? (answers[field.note.field] as string)
                          : ""
                      }
                      onChange={(event) =>
                        setAnswers((current) => ({
                          ...current,
                          [field.note!.field]: event.currentTarget.value,
                        }))
                      }
                      placeholder="Or type your own answer"
                      aria-label={`${field.title}: your own answer`}
                      className="h-[28px] text-[13.5px]"
                    />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      {plainFields.length > 0 ? (
        <div className="flex flex-col gap-[10px]">
          {plainFields.map((field) => (
            <div key={field.field} className="flex flex-col gap-[4px]">
              {repeatsTitle(field.title) ? null : (
                <span className="text-[12.5px] text-muted-foreground">{field.title}</span>
              )}
              <FieldControl
                field={field}
                value={answers[field.field]}
                onChange={(next) => setAnswers((current) => ({ ...current, [field.field]: next }))}
              />
            </div>
          ))}
        </div>
      ) : null}

      {request.kind === "question" ? (
        <div className="flex items-center justify-between gap-[8px]">
          <Hints>
            {multi ? (
              <>
                <Kbd>↑↓</Kbd>
                <Kbd>Space</Kbd>
                <span>or</span>
                <Kbd>1-9</Kbd>
                <span>to toggle</span>
                <Kbd>Enter</Kbd>
                <span>to submit</span>
                <Kbd>Esc</Kbd>
                <span>to decline</span>
                <span>· or type below</span>
              </>
            ) : choiceFields.length > 0 ? (
              <>
                <Kbd>↑↓</Kbd>
                <Kbd>Enter</Kbd>
                <span>or</span>
                <Kbd>1-9</Kbd>
                <span>to choose</span>
                <Kbd>Esc</Kbd>
                <span>to decline</span>
                <span>· or type your own answer below</span>
              </>
            ) : (
              <>
                <Kbd>Esc</Kbd>
                <span>to dismiss</span>
                <span>· type your answer below</span>
              </>
            )}
          </Hints>
          <SubmitButton
            count={selected}
            disabled={selected + typed === 0}
            onClick={submit}
          />
        </div>
      ) : (
        <Hints>
          <Kbd>↑↓</Kbd>
          <Kbd>Enter</Kbd>
          <span>or</span>
          <Kbd>1-9</Kbd>
          <span>to choose</span>
          <Kbd>Esc</Kbd>
          <span>to decline</span>
        </Hints>
      )}
    </div>
  );
}
