import {
  ChevronDown,
  CircleCheck,
  CircleDot,
  GitMerge,
  GitPullRequest,
  MessageSquare,
  Search,
  X,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";

import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubPage } from "@/protocol/GithubPage";
import { Input } from "@/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/ui/popover";

import {
  CHECKS_CHOICES,
  REVIEW_CHOICES,
  SORT_CHOICES,
  checkTone,
  chipsOf,
  formatQuery,
  hasFilters,
  plural,
  reviewTag,
  rowMeta,
  stateStyle,
  type Chip,
  type ListQuery,
  type QueryAction,
  type ValueFilter,
} from "./pane.logic";
import { EmptyState, LabelPill, StateGlyph } from "./parts";

/**
 * The pane's list column: the search box and the filters over it, then one row per issue or pull request. It shows
 * the state GitHub is in (loading, empty, turned off, failed) rather than an empty box, because a pane that reads
 * as "nothing here" when `gh` is missing sends people looking for the wrong problem.
 */

interface Option {
  value: string;
  label: string;
  /** A label's colour, drawn as a swatch. */
  color?: string;
}

export const LIST_WIDTH = 380;

export function GithubList({
  query,
  page,
  loading,
  error,
  selected,
  issuesEnabled,
  now,
  onAction,
  onOpen,
}: {
  query: ListQuery;
  page: GithubPage | undefined;
  loading: boolean;
  error: unknown;
  /** The number the detail column is showing, so its row stays lit. */
  selected: number | null;
  issuesEnabled: boolean | null;
  now: number;
  onAction: (action: QueryAction) => void;
  onOpen: (item: GithubItem) => void;
}) {
  const chips = chipsOf(query);
  const items = page?.items ?? [];

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-col gap-2 border-b border-border p-3">
        {/* Keyed on the committed query, so a filter picked elsewhere replaces anything left uncommitted in the box. */}
        <SearchBox key={formatQuery(query)} query={query} onAction={onAction} />
        <StateTabs query={query} page={page} onAction={onAction} />
        <div className="flex flex-wrap items-center gap-1.5">
          {chips.map((chip) => (
            <ChipButton key={chip.id} chip={chip} query={query} page={page} onAction={onAction} />
          ))}
          {hasFilters(query) ? (
            <button
              type="button"
              onClick={() => onAction({ type: "clear" })}
              className="inline-flex h-[26px] items-center gap-1 rounded-[6px] px-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
            >
              <X aria-hidden size={12} />
              Clear
            </button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {items.length === 0 ? (
          error ? (
            <ListError error={error} />
          ) : loading ? (
            <ListSkeleton />
          ) : (
            <EmptyList query={query} issuesEnabled={issuesEnabled} />
          )
        ) : (
          <>
            {/* A failed refresh keeps the rows it already had, with the reason above them. */}
            {error ? <ListError error={error} /> : null}
            {loading ? <ListSkeleton /> : null}
            {items.map((item) => (
              <ItemRow key={`${item.kind}-${item.number}`} item={item} now={now} selected={item.number === selected} onOpen={() => onOpen(item)} />
            ))}
          </>
        )}
      </div>

      {error === null && items.length > 0 && page ? (
        <div className="shrink-0 border-t border-border p-3 text-[11.5px] text-subtle-foreground">
          {page.next === null ? `${plural(page.total, "result")}` : `Showing ${items.length} of ${page.total}`}
        </div>
      ) : null}
    </div>
  );
}

/** The search box holds the whole query, so nothing filters out of sight; Enter commits it. */
function SearchBox({ query, onAction }: { query: ListQuery; onAction: (action: QueryAction) => void }) {
  const text = formatQuery(query);
  const [draft, setDraft] = useState<string | null>(null);

  return (
    <div className="relative">
      <Search aria-hidden size={14} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-subtle-foreground" />
      <Input
        aria-label="Search issues and pull requests"
        placeholder="Search, e.g. is:open label:bug author:@me"
        value={draft ?? text}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => setDraft(null)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            onAction({ type: "search", text: event.currentTarget.value });
            setDraft(null);
          } else if (event.key === "Escape") {
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
        className="h-[30px] rounded-[6px] border-panel-border bg-inset pl-8 text-[12.5px] shadow-none placeholder:text-subtle-foreground focus-visible:ring-0"
      />
    </div>
  );
}

function StateTabs({ query, page, onAction }: { query: ListQuery; page: GithubPage | undefined; onAction: (action: QueryAction) => void }) {
  const pull = query.kind === "pulls";
  const tabs: { state: "open" | "closed"; label: string; icon: LucideIcon; count: number | undefined }[] = [
    { state: "open", label: "Open", icon: pull ? GitPullRequest : CircleDot, count: page?.open },
    { state: "closed", label: "Closed", icon: pull ? GitMerge : CircleCheck, count: page?.closed },
  ];
  return (
    <div role="tablist" aria-label="Open or closed" className="flex h-[30px] items-center gap-0.5 rounded-[7px] border border-border bg-inset p-0.5">
      {tabs.map((tab) => {
        const active = tab.state === query.state;
        const Icon = tab.icon;
        return (
          <button
            key={tab.state}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onAction({ type: "state", state: tab.state })}
            className={cn(
              "inline-flex h-[26px] items-center gap-1.5 rounded-[5px] border px-2.5 text-[12.5px] font-medium transition-colors",
              active
                ? "border-panel-border bg-secondary-hover text-foreground shadow-sm"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            <Icon aria-hidden size={13} />
            {tab.label}
            {tab.count === undefined ? null : (
              <span className="inline-flex h-4 min-w-[18px] items-center justify-center rounded-full bg-accent px-[5px] text-[10.5px] text-muted-foreground">
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

const ANY_LABELS: Record<ValueFilter, string> = {
  author: "Any author",
  label: "Any label",
  assignee: "Anyone",
  milestone: "Any milestone",
};

/** The choices a filter offers: what the loaded page already shows, plus `@me` where GitHub understands it. */
function optionsFor(chip: Chip, page: GithubPage | undefined): Option[] {
  if (chip.id === "review") return REVIEW_CHOICES.map((choice) => ({ value: choice.value, label: choice.label }));
  if (chip.id === "checks") return CHECKS_CHOICES.map((choice) => ({ value: choice.value, label: choice.label }));
  if (chip.id === "sort") return SORT_CHOICES.map((choice) => ({ value: choice.value, label: choice.label }));

  const found = new Map<string, Option>();
  const add = (value: string, label: string, color?: string) => {
    if (value !== "" && !found.has(value)) found.set(value, { value, label, ...(color === undefined ? {} : { color }) });
  };
  if (chip.id === "author" || chip.id === "assignee") add("@me", "@me");
  for (const item of page?.items ?? []) {
    if (chip.id === "author") add(item.author, item.author);
    if (chip.id === "assignee") for (const user of item.assignees) add(user.login, user.login);
    if (chip.id === "label") for (const label of item.labels) add(label.name, label.name, label.color);
    if (chip.id === "milestone" && item.milestone) add(item.milestone.title, item.milestone.title);
  }
  return [...found.values()];
}

function ChipButton({ chip, query, page, onAction }: { chip: Chip; query: ListQuery; page: GithubPage | undefined; onAction: (action: QueryAction) => void }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const options = optionsFor(chip, page);
  const shown = options.filter((option) => option.label.toLowerCase().includes(filter.trim().toLowerCase()));
  const current = chip.id === "review" ? query.review : chip.id === "checks" ? query.checks : chip.id === "sort" ? query.sort : query[chip.id];

  const pick = (value: string) => {
    if (chip.id === "review") onAction({ type: "review", value: value as ListQuery["review"] });
    else if (chip.id === "checks") onAction({ type: "checks", value: value as ListQuery["checks"] });
    else if (chip.id === "sort") onAction({ type: "sort", value: value as ListQuery["sort"] });
    else onAction({ type: "filter", field: chip.id, value });
    setOpen(false);
    setFilter("");
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setFilter("");
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex h-[26px] items-center gap-1 rounded-[6px] border px-[9px] text-xs font-medium transition-colors",
            chip.active
              ? "border-ring bg-accent text-foreground"
              : "border-panel-border bg-background text-muted-foreground hover:bg-secondary-hover hover:text-foreground",
          )}
        >
          {chip.label}
          <ChevronDown aria-hidden size={12} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="flex w-[260px] flex-col gap-2 rounded-[10px] border-panel-border p-2.5 shadow-lg">
        <div className="flex items-center justify-between px-0.5">
          <span className="text-[10.5px] font-semibold tracking-[0.08em] text-subtle-foreground uppercase">GitHub</span>
          <span className="text-[10.5px] text-subtle-foreground">Esc closes</span>
        </div>
        <Input
          autoFocus
          aria-label={`Filter ${chip.id}`}
          placeholder="Filter"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && shown.length === 1) pick(shown[0].value);
          }}
          className="h-7 text-xs"
        />
        <div className="flex max-h-[280px] flex-col gap-0.5 overflow-y-auto">
          {chip.id === "review" || chip.id === "checks" || chip.id === "sort" ? null : (
            <MenuRow label={ANY_LABELS[chip.id]} checked={current === ""} onClick={() => pick("")} />
          )}
          {shown.map((option) => (
            <MenuRow
              key={option.value}
              label={option.label}
              checked={current === option.value}
              color={option.color}
              onClick={() => pick(option.value)}
            />
          ))}
          {shown.length === 0 ? <div className="px-2 py-1.5 text-[11.5px] text-subtle-foreground">Nothing matches</div> : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function MenuRow({ label, checked, color, onClick }: { label: string; checked: boolean; color?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex items-center gap-2 rounded-[6px] border border-transparent px-2 py-[5px] text-left text-[12.5px] text-foreground transition-colors hover:bg-secondary-hover",
        checked && "border-ring",
      )}
    >
      {color === undefined ? null : <span aria-hidden className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {checked ? <span className="text-[10.5px] text-subtle-foreground">✓</span> : null}
    </button>
  );
}

function ItemRow({ item, now, selected, onOpen }: { item: GithubItem; now: number; selected: boolean; onOpen: () => void }) {
  const style = stateStyle(item);
  const tag = item.kind === "pulls" ? reviewTag(item.review) : null;
  const checks = item.kind === "pulls" && item.checks !== null ? checkTone(item.checks) : null;
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-current={selected}
      className={cn(
        "relative flex w-full items-start gap-2.5 border-b border-border px-3.5 py-[9px] text-left transition-colors",
        selected ? "bg-row-active" : "hover:bg-row-hover",
      )}
    >
      {selected ? <span aria-hidden className="absolute top-0 bottom-0 left-0 w-0.5 bg-primary" /> : null}
      <span className="flex w-3.5 shrink-0 justify-center pt-0.5">
        <StateGlyph icon={style.icon} tone={style.tone} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 flex-1 text-[13px] font-medium break-words text-foreground">{item.title}</span>
          {item.draft ? (
            <span className="shrink-0 rounded-full border border-panel-border px-[7px] py-px text-[11px] font-medium text-muted-foreground">
              Draft
            </span>
          ) : null}
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11.5px] text-subtle-foreground">{rowMeta(item, now)}</span>
          {item.labels.slice(0, 3).map((label) => (
            <LabelPill key={label.id || label.name} label={label} />
          ))}
          {item.labels.length > 3 ? <span className="text-[11.5px] text-subtle-foreground">+{item.labels.length - 3}</span> : null}
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2 text-[11.5px]">
        {checks === null ? null : (
          <StateGlyph icon={checks === "open" ? "circle-check" : checks === "closed" ? "circle-slash" : "circle-dot"} tone={checks} />
        )}
        {tag ? (
          <span
            className={cn("rounded-[4px] px-1.5 py-px font-medium", tag.tone === "open" ? "text-state-open" : "text-state-closed")}
            style={{ backgroundColor: "color-mix(in srgb, currentColor 12%, transparent)" }}
          >
            {tag.label}
          </span>
        ) : null}
        {item.comments > 0 ? (
          <span className="inline-flex items-center gap-[3px] text-subtle-foreground">
            <MessageSquare aria-hidden size={13} />
            {item.comments}
          </span>
        ) : null}
      </span>
    </button>
  );
}

/** Seven rows of what a row looks like, pulsing while the first page is on its way. */
function ListSkeleton() {
  return (
    <div aria-hidden className="animate-pulse">
      {Array.from({ length: 7 }, (_, index) => (
        <div key={index} className="flex items-start gap-2.5 border-b border-border px-3.5 py-[11px]">
          <div className="size-3.5 shrink-0 rounded-full bg-muted" />
          <div className="flex min-w-0 flex-1 flex-col gap-[7px]">
            <div className="h-2.5 rounded-[4px] bg-muted" style={{ width: `${55 + (index % 3) * 12}%` }} />
            <div className="h-2 rounded-[4px] bg-muted" style={{ width: "35%" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyList({ query, issuesEnabled }: { query: ListQuery; issuesEnabled: boolean | null }) {
  const off = query.kind === "issues" && issuesEnabled === false;
  return (
    <EmptyState
      lead={<Search size={17} />}
      title={off ? "Issues are turned off for this repository." : query.kind === "issues" ? "No issues match this search." : "No pull requests match this search."}
      text="Search with GitHub syntax, e.g. is:open label:bug author:@me"
    />
  );
}

/** The destructive notice the pane shows instead of a list it could not read. */
export function ListError({ error }: { error: unknown }) {
  return (
    <div className="p-3">
      <div className="flex flex-wrap items-center gap-2 rounded-[6px] border border-destructive-subtle-border bg-destructive-subtle px-2.5 py-1.5 text-xs text-destructive">
        <span className="font-semibold">Could not load</span>
        <span className="min-w-0 break-words">{messageOf(error)}</span>
      </div>
    </div>
  );
}
