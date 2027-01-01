import { Ban, Check, Eye, EyeOff, KeyRound, TriangleAlert, X } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useNarrow } from "@/hooks/useMediaQuery";
import { useBackCloses } from "@/lib/backEntries";
import { isImeKey } from "@/lib/ime";
import { useGitStatus } from "@/context/useGitStatus";
import { lastPathSegment } from "@/lib/path";
import { takesTyping } from "@/lib/typing";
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
import { overlayOpen } from "../parts";
import { closeCard } from "../timeline/motion";
import { collectAnswers, isSecret, type Answer } from "./question.logic";
import { useResolvedRequests, type SettledRequest } from "./resolvedRequests";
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

/** A keycap shows where its key works: in a pane's card only while that card has the focus. */
const KEYCAP = "in-data-[pending-request=pane]:not-group-focus-within/card:hidden";

/** The card's keys. One in a pane takes them only while focused, so only then does it show them. */
function Hints({ embedded, children }: { embedded: boolean; children: React.ReactNode }) {
  return (
    <div className={cn("hidden flex-wrap items-center gap-1.5 text-2sm text-subtle-foreground", embedded ? "md:group-focus-within/card:flex" : "md:flex")}>
      {children}
    </div>
  );
}

/**
 * One of the card's two regions. Docked to the message box, each scrolls in its own clamped box; standing in the
 * timeline, the card has no clamps of its own and the conversation's scroll carries it.
 */
function Region({ inline, clamped, flowing, children }: {
  inline: boolean;
  clamped: string;
  flowing: string;
  children: React.ReactNode;
}) {
  if (inline) return <div className={flowing}>{children}</div>;
  return <ScrollArea className={clamped} viewportClassName="overscroll-contain">{children}</ScrollArea>;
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
  description: string | null;
  checked: boolean;
  multi: boolean;
  onChoose: () => void;
}) {
  return (
    <button
      type="button"
      data-option={index}
      data-multi={multi || undefined}
      aria-pressed={checked}
      onClick={onChoose}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left outline-none transition-colors",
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
        <span className="text-sm leading-5 font-medium text-foreground">{title}</span>
        {description ? (
          <span className="text-2sm text-muted-foreground">{description}</span>
        ) : null}
      </span>
      {/* A square that fills for a multi-select; a single choice shows only its check. */}
      <span className="flex h-5 shrink-0 items-center" aria-hidden>
        <span
          className={cn(
            "flex size-4 items-center justify-center rounded-xs",
            multi && (checked ? "bg-primary text-primary-foreground" : "bg-input"),
            !multi && "text-foreground",
          )}
        >
          {checked ? <Check className={cn("motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-50 duration-150", multi ? "size-3" : "size-4")} strokeWidth={multi ? 3 : 2.5} /> : null}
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
    <div className="mx-3 mb-3 flex md:mx-4 flex-wrap items-center gap-x-3 gap-y-1 text-2sm text-muted-foreground">
      {effects.map((effect) => (
        <span key={effect} className="flex items-center gap-1.5 font-medium text-warning">
          <TriangleAlert aria-hidden className="size-3.5" />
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
        "h-auto min-h-8 max-w-full py-1 text-left text-sm whitespace-normal max-sm:w-full max-sm:justify-start",
        tone === "reject" && "text-destructive hover:text-destructive",
      )}
    >
      {name}
      <Kbd className={cn("shrink-0", KEYCAP, tone === "primary" && "bg-primary-foreground/15 text-primary-foreground")}>{String(index + 1)}</Kbd>
    </Button>
  );
}

/** The command and the password for it: hidden while typed, and kept from password managers, which would offer to save it. */
function SecretInput({ command, folder, admin, label, value, onChange, onSubmit }: {
  command: string;
  folder: string;
  admin: boolean;
  label: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
}) {
  const [shown, setShown] = useState(false);
  const Icon = shown ? EyeOff : Eye;
  return (
    <>
      <pre className="max-h-48 overflow-auto rounded-md bg-inset px-2.5 py-2 font-mono text-2sm leading-5 break-words whitespace-pre-wrap text-foreground select-text">{command}</pre>
      <p className="mb-1 text-2sm break-words text-muted-foreground">In {folder}</p>
      <div className="flex items-center gap-1.5">
        <Input
          type={shown ? "text" : "password"}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isImeKey(event.nativeEvent)) {
              event.preventDefault();
              onSubmit();
            }
          }}
          aria-label={label}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          className="h-8 text-sm"
        />
        <Button type="button" size="icon-sm" variant="ghost" aria-label={shown ? "Hide" : "Show"} aria-pressed={shown} onClick={() => setShown(!shown)}>
          <Icon aria-hidden />
        </Button>
      </div>
      <p className="text-2sm text-muted-foreground">
        {admin
          ? "Goes only to sudo, for this one command. The agent never gets it."
          : "Goes only to this command, and the agent doesn't see what it prints. If the command saves it on this computer, the agent could find it there."}
      </p>
    </>
  );
}

/** An elicitation field that is not a choice list: a line, a number, a paragraph or a switch. */
function FieldControl({
  field,
  value,
  onChange,
  onSubmit,
  title,
}: {
  field: ElicitationField;
  value: Answer | undefined;
  onChange: (next: Answer) => void;
  onSubmit: () => void;
  /** The card's own title, which names a secret; its field says why it is needed. */
  title: string;
}) {
  if (isSecret(field.kind)) {
    return <SecretInput {...field.kind.Secret} label={title} value={typeof value === "string" ? value : ""} onChange={onChange} onSubmit={onSubmit} />;
  }
  if (field.kind === "Boolean") {
    return (
      <Switch
        checked={value === true}
        onCheckedChange={onChange}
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
        className="h-8 w-40 text-sm"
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
      className="min-h-9 py-1.5 text-sm"
    />
  );
}

export function PendingRequestCard({
  threadId,
  requests,
  embedded = false,
  inline = false,
}: {
  threadId: string;
  requests: PendingRequest[];
  embedded?: boolean;
  /** Stands in the timeline as its own card, scrolling with the conversation instead of a clamped box. */
  inline?: boolean;
}) {
  const request = requests[0]!;
  // Answers belong to one request: when the agent moves on to the next one, the card starts empty again.
  const [draft, setDraft] = useState<{ id: string; answers: Record<string, Answer> }>({ id: request.id, answers: {} });
  if (draft.id !== request.id) setDraft({ id: request.id, answers: {} });
  const answers = draft.answers;
  // A lasting grant is asked for twice: the first press spells out what it covers.
  const [granting, setGranting] = useState<{ request: string; option: string } | null>(null);
  const setAnswers = (update: (current: Record<string, Answer>) => Record<string, Answer>) =>
    setDraft((current) => ({ id: current.id, answers: update(current.answers) }));

  const choices = request.kind === "permission" ? request.options : [];
  const lasting = granting?.request === request.id ? choices.find((choice) => choice.id === granting.option) : undefined;
  useBackCloses(useNarrow() && lasting !== undefined, () => setGranting(null));
  const answerApproval = (option: { id: string; kind: string }) => {
    if (option.kind === "allow_always") setGranting({ request: request.id, option: option.id });
    else void respondApproval(threadId, request.id, option.id);
  };
  const fields = request.kind === "question" ? request.fields : [];
  const choiceFields = fields.filter(isChoice);
  const plainFields = fields.filter((field) => !isChoice(field));
  const response = collectAnswers(fields, answers);
  const canSubmit = Object.keys(response).length > 0;

  const decline = () => {
    if (lasting !== undefined) setGranting(null);
    else if (request.kind === "permission") void respondApproval(threadId, request.id, null);
    else void respondQuestion(threadId, request.id, null);
  };

  const submit = () => {
    if (canSubmit) void respondQuestion(threadId, request.id, response);
  };

  const choose = (field: ElicitationField, value: string) => {
    setAnswers((current) => {
      if (field.kind !== "MultiChoice") {
        const next = { ...current, [field.field]: value };
        if (field.note) delete next[field.note.field];
        return next;
      }
      const held = current[field.field];
      const existing = Array.isArray(held) ? held : [];
      return {
        ...current,
        [field.field]: existing.includes(value)
          ? existing.filter((item) => item !== value)
          : [...existing, value],
      };
    });
  };

  /** Every option the card offers, in key order: permissions first, then each question's options. */
  const numbered = [
    ...choices.map((choice) => ({
      field: null as string | null,
      pick: () => {
        if (lasting === undefined) answerApproval(choice);
      },
    })),
    ...choiceFields.flatMap((field) =>
      field.options.map((option) => ({ field: field.field, pick: () => choose(field, option.value) })),
    ),
  ];

  const cardRef = useRef<HTMLDivElement>(null);

  // Digits, Enter and Esc, as the old app's chat scope handled them; a focused field keeps its own keys.
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    // A dialog or overlay that is open owns the keyboard: a digit, Enter or Esc there must never answer the
    // request behind it (Settings approving an agent action is the case this guards).
    if (event.defaultPrevented || overlayOpen()) return;
    const target = event.target as HTMLElement | null;
    // A card in a subagent's pane only takes keys while focused, so one keystroke never answers both it and the
    // conversation's card, which keeps Esc and the digits. Two conversation cards also need focus to choose.
    const focused = target instanceof Node && cardRef.current?.contains(target);
    if (!focused && (embedded || document.querySelectorAll('[data-pending-request="chat"]').length > 1)) return;
    // A key pressed inside another card belongs to that card alone.
    if (!focused && target instanceof Element && target.closest("[data-pending-request]")) return;
    if (takesTyping(target)) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === "Escape") {
      event.preventDefault();
      decline();
    } else if (/^[1-9]$/.test(event.key)) {
      const at = Number(event.key) - 1;
      const picked = numbered[at];
      if (!picked) return;
      event.preventDefault();
      picked.pick();
      // The key may pick an option scrolled out of the list; bring it into view so the choice is seen.
      if (picked.field !== null) cardRef.current?.querySelector(`[data-option="${at}"]`)?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter" && request.kind === "question") {
      // A button keeps Enter, except an option already chosen: a click leaves it focused, and Enter then means submit.
      // A single choice Tab has only reached is picked first; among several, Space ticks and Enter submits.
      if (target?.tagName === "BUTTON") {
        const chosen = target.matches('[data-option][aria-pressed="true"]');
        const several = target.matches("[data-option][data-multi]");
        if (event.repeat || !canSubmit || !(chosen || several)) return;
      }
      event.preventDefault();
      submit();
    }
  });
  useEffect(() => {
    // Capture phase: the old app declined a pending question before Escape reached the turn that queued it.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // Only a question that takes several options has a number worth saying.
  const ticked = Object.values(response).reduce<number>((total, value) => total + (Array.isArray(value) ? value.length : 0), 0);
  const digits = numbered.length === 1 ? "1" : `1–${Math.min(9, numbered.length)}`;
  // A command is read as code, under what the agent says it is for, or a plain question when the title only repeats it.
  const command =
    request.kind === "permission" && request.tool?.kind === "execute" ? (request.tool.details?.command ?? null) : null;

  // A one-question form often names its field with the question itself (m4code's own ask tools always do); the card's
  // title already says it.
  const repeatsTitle = (label: string) => label.trim() === request.title.trim();

  const declineButton = (
    <Button type="button" size="sm" variant="ghost" className="text-muted-foreground" onClick={decline}>
      Decline
    </Button>
  );

  return (
    // The title and the actions stay put; only the options scroll, on the app's own scrollbar. A long title scrolls
    // within its own third of the card, so it can never squeeze the options out. Inline, nothing is clamped: the
    // timeline's own scroll carries the whole card.
    <div
      data-pending-request={embedded ? "pane" : "chat"}
      ref={cardRef}
      tabIndex={inline ? -1 : undefined}
      className={cn(
        "group/card flex flex-col break-words",
        inline ? "rounded-xl border border-panel-border bg-card outline-none" : "max-h-[45dvh] rounded-t-xl border-b border-panel-border",
      )}
    >
      <Region inline={inline} clamped="max-h-[15dvh] shrink-0" flowing="shrink-0">
        <div className="flex items-baseline gap-2 px-3 pt-3 pb-2 md:px-4">
          <p className="min-w-0 flex-1 text-sm font-semibold text-foreground">
            {request.title === command ? "Run this command?" : request.title}
          </p>
          {requests.length > 1 ? (
            <p className="shrink-0 text-2sm text-muted-foreground">
              {`${requests.length - 1} more ${requests.length === 2 ? "request" : "requests"}`}
            </p>
          ) : null}
        </div>
        {command === null ? null : (
          <>
            <pre className="mx-3 mb-3 rounded-md md:mx-4 bg-inset px-2.5 py-2 font-mono text-2sm leading-5 whitespace-pre-wrap text-foreground select-text">
              {command}
            </pre>
            <CommandContext threadId={threadId} command={command} />
          </>
        )}
      </Region>

      <Region inline={inline} clamped="flex min-h-0 flex-1 flex-col" flowing="flex flex-col">
        <div className="flex flex-col gap-3 px-3 pb-3 md:px-4">
          {lasting !== undefined ? (
            <div role="group" aria-label="Confirm a lasting permission" className="flex flex-wrap items-center gap-2 rounded-md bg-inset px-3 py-2.5 motion-safe:animate-in motion-safe:fade-in duration-200">
              <p className="min-w-[16rem] flex-1 text-sm leading-5 text-foreground">
                {lasting.name.replace(/[.?]$/, "")}?
                <span className="block text-2sm text-muted-foreground">The agent will not ask again for these.</span>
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
            <div className="flex min-w-0 flex-col gap-2.5">
              {choiceFields.map((field) => {
                const base = numbered.findIndex((entry) => entry.field === field.field);
                const value = answers[field.field];
                const note = field.note?.field;
                const custom = note ? answers[note] : undefined;
                return (
                  <div key={field.field} className="flex flex-col gap-1.5">
                    {repeatsTitle(field.title) ? null : (
                      <span className="text-2sm font-medium whitespace-pre-wrap text-muted-foreground select-text">{field.title}</span>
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
                    {note === undefined ? null : (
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
                          if (event.key === "Enter" && !isImeKey(event.nativeEvent)) {
                            event.preventDefault();
                            submit();
                          }
                        }}
                        placeholder="Or type your own answer"
                        aria-label={`${field.title}: your own answer`}
                        className="h-8 text-sm"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}

          {plainFields.length > 0 ? (
            <div className="flex flex-col gap-2.5">
              {plainFields.map((field) => (
                <div key={field.field} className="flex flex-col gap-1">
                  {repeatsTitle(field.title) ? null : (
                    <span className="text-2sm font-medium whitespace-pre-wrap text-muted-foreground select-text">{field.title}</span>
                  )}
                  <FieldControl
                    // A new request starts hidden, whatever the last one showed.
                    key={request.id}
                    field={field}
                    value={answers[field.field]}
                    onChange={(next) => setAnswers((current) => ({ ...current, [field.field]: next }))}
                    onSubmit={submit}
                    title={request.title}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </Region>

      {request.kind === "question" ? (
        <div className="flex items-center justify-between gap-2 border-t border-panel-border px-3 py-2 md:px-4">
          <Hints embedded={embedded}>
            {choiceFields.length > 0 && <><Kbd>{digits}</Kbd> to choose</>}
            <Kbd>Enter</Kbd> to submit
            <Kbd>Esc</Kbd> to decline
          </Hints>
          <div className="ml-auto flex items-center gap-2">
            {declineButton}
            <Button type="button" size="sm" disabled={!canSubmit} onClick={submit}>
              <Check aria-hidden />
              {ticked === 0 ? "Submit" : `Submit (${ticked})`}
            </Button>
          </div>
        </div>
      ) : (
        // Only the digits and Esc act on an approval; a row is a button, so Tab and Enter work as they would anywhere.
        <div className="flex items-center justify-between px-3 pb-3 md:px-4">
          <Hints embedded={embedded}>
            <Kbd>{digits}</Kbd> to choose
            <Kbd>Esc</Kbd> {lasting === undefined ? "to decline" : "to go back"}
          </Hints>
          {embedded && !choices.some((choice) => isReject(choice.kind)) && declineButton}
        </div>
      )}
    </div>
  );
}

/**
 * A request just settled, standing where its card was so the answer does not vanish mid-read: the outcome, the
 * request's title and what was chosen. The timeline turns the one card into the other (`timeline/motion.ts`).
 * Dismissible, and retired when a new turn starts.
 */
export function SettledRequestCard({ threadId, entry }: { threadId: string; entry: SettledRequest }) {
  const dismiss = useResolvedRequests((state) => state.dismiss);
  return <SettledCard entry={entry} onDismiss={(card) => closeCard(card, () => dismiss(threadId, entry.id))} />;
}

/** The card itself. One drawn from the conversation's own answer entry stays, so it has nothing to dismiss. */
export function SettledCard({ entry, onDismiss }: {
  entry: Pick<SettledRequest, "id" | "kind" | "title" | "outcome" | "detail" | "secret">;
  onDismiss?: (card: HTMLElement) => void;
}) {
  const card = useRef<HTMLDivElement>(null);
  const declined = entry.outcome === "declined";
  const label = entry.outcome === "answered" ? (entry.secret === undefined ? "Answered" : entry.secret.admin ? "Password entered" : "Secret entered") : entry.outcome === "allowed" ? "Allowed" : "Declined";
  const isQuestion = entry.kind === "question";
  return (
    <div
      ref={card}
      data-settled-request={entry.id}
      className="relative flex items-start gap-2.5 rounded-xl border border-panel-border bg-card px-3 py-2.5 md:px-4"
    >
      {declined ? (
        <Ban aria-hidden className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
      ) : entry.secret !== undefined ? (
        <KeyRound aria-hidden className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
      ) : (
        <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
      )}
      <div className="min-w-0 flex-1 text-2sm leading-5 break-words">
        {isQuestion ? (
          <>
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">{label}</span>
              {entry.detail === null ? null : (
                <>
                  {" · "}
                  <span className="font-medium text-foreground">{entry.detail}</span>
                </>
              )}
            </p>
            <p className={cn("line-clamp-2 text-subtle-foreground", entry.secret !== undefined && "font-mono")} title={entry.secret?.command ?? entry.title}>
              {entry.secret?.command ?? entry.title}
            </p>
          </>
        ) : (
          <p className="text-muted-foreground">
            <span className="font-medium text-foreground">{label}</span>
            {" · "}
            {entry.title}
            {entry.detail === null ? null : ` · ${entry.detail}`}
          </p>
        )}
      </div>
      {onDismiss === undefined ? null : <button
        type="button"
        data-touch="off"
        aria-label="Dismiss"
        title="Dismiss"
        onClick={() => onDismiss(card.current!)}
        // Drawn small so the card stays compact; pressed anywhere in a finger's reach of it.
        className="relative mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-colors after:absolute after:-inset-2.5 hover:bg-row-hover hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden />
      </button>}
    </div>
  );
}
