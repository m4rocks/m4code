import { Check, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useGitStatus } from "@/context/useGitStatus";
import { lastPathSegment } from "@/lib/path";
import { cn } from "@/lib/utils";
import type { ElicitationField } from "@/protocol/ElicitationField";
import type { PendingRequest } from "@/protocol/PendingRequest";
import { hostForThread } from "@/runtime/api";
import { useAppStore } from "@/runtime/store";
import { Button } from "@/ui/button";
import { Input } from "@/ui/input";
import { ScrollArea } from "@/ui/scroll-area";
import { Switch } from "@/ui/switch";
import { Textarea } from "@/ui/textarea";

import { commandEffects } from "./command.logic";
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
    if (typeof value === "string" && value.trim() !== "") return total + 1;
    return total;
  }, 0);
}

/** A keycap shows where its key works: in a pane's card only while that card has the focus. */
const KEYCAP = "in-data-[pending-request=pane]:not-group-focus-within/card:hidden";

/** The card's keys. One in a pane takes them only while focused, so only then does it show them. */
function Hints({ embedded, children }: { embedded: boolean; children: React.ReactNode }) {
  return (
    <div className={cn("hidden flex-wrap items-center gap-[6px] text-[13px] text-subtle-foreground", embedded ? "md:group-focus-within/card:flex" : "md:flex")}>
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
      data-option={index}
      aria-pressed={checked}
      onClick={onChoose}
      className={cn(
        "flex w-full items-start gap-[10px] rounded-[8px] px-[10px] py-[8px] text-left outline-none transition-colors",
        // Focus draws heavier than selection so a selected row still shows where the keyboard is.
        "ring-1 ring-inset hover:bg-accent focus-visible:ring-2 focus-visible:ring-muted-foreground",
        checked ? "bg-row-active ring-ring" : "bg-background ring-transparent",
      )}
    >
      {/* The keycap, the title's first line and the indicator share one 20px line, so they centre on each other. */}
      <Kbd className={cn("shrink-0", KEYCAP, checked && "bg-primary text-primary-foreground")}>
        {String(index + 1)}
      </Kbd>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[13.5px] leading-5 font-medium text-foreground">{title}</span>
        {description ? (
          <span className="text-[13px] text-muted-foreground">{description}</span>
        ) : null}
      </span>
      {/* A square that fills for a multi-select; a single choice shows only its check. */}
      <span className="flex h-5 shrink-0 items-center" aria-hidden>
        <span
          className={cn(
            "flex size-4 items-center justify-center rounded-[4px]",
            multi && (checked ? "bg-primary text-primary-foreground" : "bg-input"),
            !multi && "text-foreground",
          )}
        >
          {checked ? <Check className={multi ? "size-3" : "size-4"} strokeWidth={multi ? 3 : 2.5} /> : null}
        </span>
      </span>
    </button>
  );
}

/** Where a command would run and what it would reach, so an approval is judged on more than its text. */
function CommandContext({ threadId, command }: { threadId: string; command: string }) {
  const cwd = useAppStore((state) => state.threads[threadId]?.cwd ?? null);
  const branch = useGitStatus(cwd, null, hostForThread(threadId)).status?.branch ?? null;
  const effects = commandEffects(command);
  if (cwd === null && effects.length === 0) return null;
  return (
    <div className="mx-3 mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
      {effects.map((effect) => (
        <span key={effect} className="flex items-center gap-1.5 font-medium text-warning">
          <TriangleAlert aria-hidden className="size-[13px]" />
          {effect}
        </span>
      ))}
      {cwd === null ? null : <span title={cwd}>Runs in {lastPathSegment(cwd)}{branch === null ? "" : ` on ${branch}`}</span>}
    </div>
  );
}

/** One answer to an approval, with the digit that gives it. A long rule wraps rather than being cut. */
function ApprovalButton({ index, name, title, tone, onChoose }: {
  index: number;
  name: string;
  /** All of it, when the button says it short. */
  title?: string;
  tone: "primary" | "allow" | "reject";
  onChoose: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      data-option={index}
      title={title}
      variant={tone === "primary" ? "default" : tone === "allow" ? "secondary" : "ghost"}
      onClick={onChoose}
      className={cn(
        "h-auto min-h-8 max-w-full py-1.5 text-left text-[13.5px] whitespace-normal max-sm:w-full max-sm:justify-start",
        tone === "reject" && "text-destructive hover:text-destructive",
      )}
    >
      {name}
      <Kbd className={cn("shrink-0", KEYCAP, tone === "primary" && "bg-primary-foreground/15 text-primary-foreground")}>{String(index + 1)}</Kbd>
    </Button>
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
      className="flex h-[26px] shrink-0 items-center gap-[6px] rounded-[6px] bg-primary px-[10px] text-[13px] font-medium text-primary-foreground outline-none hover:bg-primary-hover disabled:pointer-events-none disabled:bg-secondary disabled:text-subtle-foreground"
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
  embedded = false,
  answeredBelow = false,
}: {
  threadId: string;
  requests: PendingRequest[];
  embedded?: boolean;
  /** The message box under the card takes an answer of the user's own, so the card needs no field for one. */
  answeredBelow?: boolean;
}) {
  const request = requests[0];
  // Answers belong to one request: when the agent moves on to the next one, the card starts empty again.
  const [draft, setDraft] = useState<{ id: string | null; answers: Record<string, Answer> }>({
    id: request?.id ?? null,
    answers: {},
  });
  if (draft.id !== (request?.id ?? null)) setDraft({ id: request?.id ?? null, answers: {} });
  const answers = draft.answers;
  // A lasting grant is asked for twice: the first press spells out what it covers.
  const [granting, setGranting] = useState<{ request: string; option: string } | null>(null);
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
  const lasting = granting !== null && granting.request === request?.id ? choices.find((choice) => choice.id === granting.option) : undefined;
  const answerApproval = (option: { id: string; kind: string }) => {
    if (option.kind === "allow_always") setGranting({ request: request.id, option: option.id });
    else void respondApproval(threadId, request.id, option.id);
  };
  const fields = request.kind === "question" ? request.fields : [];
  const choiceFields = fields.filter(isChoice);
  const plainFields = fields.filter((field) => !isChoice(field));
  const response = collectAnswers(fields, answers);
  const canSubmit = Object.keys(response).length > 0;

  /** Every option the card offers, in key order: permissions first, then each question's options. */
  const numbered: { field: string | null; value: string }[] = [
    ...choices.map((choice) => ({ field: null, value: choice.id })),
    ...choiceFields.flatMap((field) =>
      field.options.map((option) => ({ field: field.field, value: option.value })),
    ),
  ];

  const decline = () => {
    if (lasting !== undefined) {
      setGranting(null);
      return;
    }
    if (request.kind === "permission") void respondApproval(threadId, request.id, null);
    else void respondQuestion(threadId, request.id, null);
  };

  const submit = () => {
    if (request.kind === "permission") {
      const picked = choices.find((choice) => !isReject(choice.kind))?.id ?? choices[0]?.id;
      if (picked !== undefined) void respondApproval(threadId, request.id, picked);
      return;
    }
    if (canSubmit) void respondQuestion(threadId, request.id, response);
  };

  const choose = (field: ElicitationField, value: string) => {
    setAnswers((current) => {
      if (field.kind !== "MultiChoice") {
        const next = { ...current, [field.field]: value };
        if (field.note) delete next[field.note.field];
        return next;
      }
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
    embedded,
    request,
    threadId,
    numbered,
    choiceFields,
    decline,
    submit,
    choose,
    choices,
    lasting,
    answerApproval,
  });
  useEffect(() => {
    latestKeyRef.current = {
      embedded,
      request,
      threadId,
      numbered,
      choiceFields,
      decline,
      submit,
      choose,
      choices,
      lasting,
      answerApproval,
    };
  });

  const cardRef = useRef<HTMLDivElement>(null);

  // Digits, Enter and Esc, as the old app's chat scope handled them; a focused field keeps its own keys.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const current = latestKeyRef.current;
      if (!current.request) return;
      // A dialog or overlay that is open owns the keyboard: a digit, Enter or Esc there must never answer the
      // request behind it (Settings approving an agent action is the case this guards).
      if (event.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="backdrop"], [data-slot="dialog-overlay"]')) return;
      const target = event.target as HTMLElement | null;
      // A card in a subagent's pane only takes keys while focused, so one keystroke never answers both it and the
      // conversation's card, which keeps Esc and the digits. Two conversation cards also need focus to choose.
      const focused = target instanceof Node && cardRef.current?.contains(target);
      if (!focused && (current.embedded || document.querySelectorAll('[data-pending-request="chat"]').length > 1)) return;
      // A key pressed inside another card belongs to that card alone.
      if (!focused && target instanceof Element && target.closest("[data-pending-request]")) return;
      if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName ?? "")) return;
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
          const option = current.choices.find((choice) => choice.id === picked.value);
          if (option && current.lasting === undefined) current.answerApproval(option);
          return;
        }
        const field = current.choiceFields.find((entry) => entry.field === picked.field);
        if (field) current.choose(field, picked.value);
        // The key may pick an option scrolled out of the list; bring it into view so the choice is seen.
        cardRef.current
          ?.querySelector(`[data-option="${Number(event.key) - 1}"]`)
          ?.scrollIntoView({ block: "nearest" });
        return;
      }
      if (event.key === "Enter" && current.request.kind === "question" && target?.tagName !== "BUTTON") {
        event.preventDefault();
        current.submit();
      }
    };
    // Capture phase: the old app declined a pending question before Escape reached the turn that queued it.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  if (!request) return null;

  const selected = chosenCount(choiceFields, response);
  const digits = numbered.length === 1 ? "1" : `1–${Math.min(9, numbered.length)}`;
  // A command is read as code, under what the agent says it is for, or a plain question when the title only repeats it.
  const command =
    request.kind === "permission" && request.tool?.kind === "execute" ? (request.tool.details?.command ?? null) : null;

  // A one-question form often names its field with the question itself (m4code's own ask tools always do); the card's
  // title already says it.
  const repeatsTitle = (label: string) => label.trim() === request.title.trim();

  return (
    // The title and the actions stay put; only the options scroll, on the app's own scrollbar. A long title scrolls
    // within its own third of the card, so it can never squeeze the options out.
    <div data-pending-request={embedded ? "pane" : "chat"} ref={cardRef} className="group/card flex max-h-[45dvh] flex-col rounded-t-[14px] border-b border-panel-border break-words">
      <ScrollArea className="max-h-[15dvh] shrink-0" viewportClassName="overscroll-contain">
        <div className="flex items-baseline gap-[8px] px-3 pt-3 pb-2">
          <p className="min-w-0 flex-1 text-[14px] font-semibold text-foreground">
            {request.title === command ? "Run this command?" : request.title}
          </p>
          {requests.length > 1 ? (
            <p className="shrink-0 text-[13px] text-muted-foreground">
              {`${requests.length - 1} more ${requests.length === 2 ? "request" : "requests"}`}
            </p>
          ) : null}
        </div>
        {command === null ? null : (
          <pre className="mx-3 mb-3 rounded-[8px] bg-inset px-[10px] py-[8px] font-mono text-[13px] leading-5 whitespace-pre-wrap text-foreground select-text">
            {command}
          </pre>
        )}
        {command === null ? null : <CommandContext threadId={threadId} command={command} />}
      </ScrollArea>

      <ScrollArea className="flex min-h-0 flex-1 flex-col" viewportClassName="overscroll-contain">
        <div className="space-y-3 px-3 pb-3">
          {lasting !== undefined ? (
            <div role="group" aria-label="Confirm a lasting permission" className="flex flex-wrap items-center gap-2 rounded-[8px] bg-inset px-3 py-2.5">
              <p className="min-w-[16rem] flex-1 text-[13.5px] leading-5 text-foreground">
                {lasting.name.replace(/[.?]$/, "")}?
                <span className="block text-[13px] text-muted-foreground">The agent will not ask again for these.</span>
              </p>
              <Button type="button" size="sm" variant="ghost" onClick={() => setGranting(null)}>Back</Button>
              <Button type="button" size="sm" autoFocus onClick={() => void respondApproval(threadId, request.id, lasting.id)}>Always allow</Button>
            </div>
          ) : choices.length > 0 ? (
            // Side by side; the refusal keeps its own colour, so the three do not read as one list of equals.
            <div className="flex flex-wrap gap-2 max-sm:flex-col">
              {choices.map((choice, index) => (
                <ApprovalButton
                  key={choice.id}
                  index={index}
                  name={choice.kind === "allow_always" ? "Always allow…" : choice.name}
                  title={choice.kind === "allow_always" ? choice.name : undefined}
                  tone={isReject(choice.kind) ? "reject" : index === 0 ? "primary" : "allow"}
                  onChoose={() => answerApproval(choice)}
                />
              ))}
            </div>
          ) : null}

          {choiceFields.length > 0 ? (
            <div className="min-w-0">
              <div className="flex flex-col gap-[10px]">
                {choiceFields.map((field) => {
                  const base = numbered.findIndex((entry) => entry.field === field.field);
                  const value = answers[field.field];
                  const note = field.note?.field;
                  const custom = note ? answers[note] : undefined;
                  return (
                    <div key={field.field} className="flex flex-col gap-[6px]">
                      {repeatsTitle(field.title) ? null : (
                        <span className="text-[13px] font-medium text-muted-foreground">{field.title}</span>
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
                      {note === undefined || answeredBelow ? null : (
                        <Input
                          value={typeof custom === "string" ? custom : ""}
                          onChange={(event) => {
                            const text = event.currentTarget.value;
                            setAnswers((current) => {
                              const next = { ...current, [note]: text };
                              if (field.kind === "Choice") delete next[field.field];
                              return next;
                            });
                          }}
                          onKeyDown={(event) => {
                            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                              event.preventDefault();
                              submit();
                            }
                          }}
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
                    <span className="text-[13px] font-medium text-muted-foreground">{field.title}</span>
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
        </div>
      </ScrollArea>

      {request.kind === "question" ? (
        <div className="flex items-center justify-between gap-[8px] border-t border-panel-border px-3 py-2">
          <Hints embedded={embedded}>
            {choiceFields.length > 0 && <><Kbd>{digits}</Kbd> to choose</>}
            <Kbd>Enter</Kbd> to submit
            <Kbd>Esc</Kbd> to decline
          </Hints>
          <div className="ml-auto flex items-center gap-3">
            <button type="button" className="text-[13px] text-muted-foreground hover:text-foreground" onClick={decline}>
              Decline
            </button>
            <SubmitButton
              count={selected}
              disabled={!canSubmit}
              onClick={submit}
            />
          </div>
        </div>
      ) : (
        // Only the digits and Esc act on an approval; a row is a button, so Tab and Enter work as they would anywhere.
        <div className="flex items-center justify-between px-3 pb-3">
          <Hints embedded={embedded}>
            <Kbd>{digits}</Kbd> to choose
            <Kbd>Esc</Kbd> {lasting === undefined ? "to decline" : "to go back"}
          </Hints>
          {embedded && !choices.some((choice) => isReject(choice.kind)) && <button type="button" className="text-[13px] text-muted-foreground hover:text-foreground" onClick={decline}>Decline</button>}
        </div>
      )}
    </div>
  );
}
