import { ChevronDown, ListFilter, MessageSquare, Search } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";

import { messageOf } from "@/lib/errors";
import { cn } from "@/lib/utils";
import type { GithubChoices } from "@/protocol/GithubChoices";
import type { GithubItem } from "@/protocol/GithubItem";
import type { GithubPage } from "@/protocol/GithubPage";
import { Button, IconButton } from "@/ui/button";
import { Input } from "@/ui/input";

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
  type ChipId,
  type ListQuery,
  type QueryAction,
} from "./pane.logic";
import { EmptyState, LabelDot, PaneTab, StateGlyph, TONE_TEXT, Tag, CheckGlyph } from "./parts";
import { Picker, type PickerOption } from "./Picker";

/**
 * The pane's list column: the search box and the filters over it, then one row per issue or pull request. It shows
 * the state GitHub is in (loading, empty, turned off, failed) rather than an empty box, because a pane that reads
 * as "nothing here" when `gh` is missing sends people looking for the wrong problem.
 */

export const LIST_WIDTH = 340;

export function GithubList({
  query,
  page,
  loading,
  loadingMore,
  onLoadMore,
  error,
  selected,
  issuesEnabled,
  choices,
  now,
  onAction,
  onOpen,
}: {
  query: ListQuery;
  page: GithubPage | undefined;
  loading: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  error: unknown;
  /** The number the detail column is showing, so its row stays lit. */
  selected: number | null;
  issuesEnabled: boolean | null;
  /** What the repository has to filter by; until it is known the filters offer what the rows show. */
  choices?: GithubChoices;
  now: number;
  onAction: (action: QueryAction) => void;
  onOpen: (item: GithubItem) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const chips = useMemo(() => chipsOf(query), [query]);
  const sort = chips.find((chip) => chip.id === "sort");
  const filters = useMemo(
    () => chips.filter((chip) => chip.id !== "sort" && (expanded || chip.active)),
    [chips, expanded],
  );
  const items = page?.items ?? [];
  const handleOpen = useCallback((target: GithubItem) => onOpen(target), [onOpen]);

  const filtered = hasFilters(query);
  return (
    <div className="scroll-thumb h-full min-h-0 overflow-y-auto">
      <div className="flex flex-col gap-2 px-2 pt-2 pb-1">
        <div className="flex items-center gap-1">
          <div className="min-w-0 flex-1">
            <SearchBox key={formatQuery(query)} query={query} onAction={onAction} />
          </div>
          <IconButton label="Filters" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="size-8 aria-expanded:bg-row-active aria-expanded:text-foreground">
            <ListFilter aria-hidden className="size-4" />
          </IconButton>
        </div>
        {(expanded || filtered) && (
          <div className="flex flex-wrap items-center gap-1">
            {filters.map((chip) => (
              <ChipButton key={chip.id} chip={chip} query={query} page={page} choices={choices} onAction={onAction} />
            ))}
            {filtered && (
              <Button variant="ghost" size="compact" onClick={() => onAction({ type: "clear" })} className="font-normal text-muted-foreground">
                Clear
              </Button>
            )}
          </div>
        )}
        <div className="flex items-center justify-between gap-1">
          <StateTabs query={query} page={page} onAction={onAction} />
          {sort && <ChipButton chip={sort} query={query} page={page} choices={choices} onAction={onAction} />}
        </div>
      </div>

      {error ? <ListError error={error} /> : null}
      {loading ? <ListSkeleton /> : null}
      {items.length === 0 ? (
        error || loading ? null : <EmptyList query={query} issuesEnabled={issuesEnabled} />
      ) : (
        // A failed refresh keeps the rows it already had, with the reason above them.
        <div className="px-2 pb-2">
          {items.map((item) => (
            <ItemRow key={`${item.kind}-${item.number}`} item={item} now={now} selected={item.number === selected} onOpen={handleOpen} />
          ))}
          {page ? (
            <div className="flex items-center justify-between gap-2 px-2 pt-2 text-xs text-subtle-foreground">
              {page.next === null ? plural(page.total, "result") : `Showing ${items.length} of ${page.total}`}
              {page.next && onLoadMore ? (
                <Button size="compact" variant="ghost" disabled={loadingMore} onClick={onLoadMore}>
                  {loadingMore ? "Loading…" : error ? "Retry loading more" : "Load more"}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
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
            event.stopPropagation();
            setDraft(null);
            event.currentTarget.blur();
          }
        }}
        className="h-8 pl-8 text-2sm shadow-none placeholder:text-subtle-foreground focus-visible:ring-2 md:text-2sm"
      />
    </div>
  );
}

function StateTabs({ query, page, onAction }: { query: ListQuery; page: GithubPage | undefined; onAction: (action: QueryAction) => void }) {
  const tabs = [
    { state: "open", label: "Open", count: page?.open },
    { state: "closed", label: "Closed", count: page?.closed },
  ] as const;
  return (
    <div role="group" aria-label="Open or closed" className="flex items-center gap-0.5">
      {tabs.map((tab) => (
        <PaneTab key={tab.state} active={query.state === tab.state} count={tab.count} onClick={() => onAction({ type: "state", state: tab.state })}>
          {tab.label}
        </PaneTab>
      ))}
    </div>
  );
}

/** The option that clears a filter, for those whose own choices do not name one. */
const ANY_LABELS: Partial<Record<ChipId, string>> = {
  author: "Any author",
  label: "Any label",
  assignee: "Anyone",
  milestone: "Any milestone",
};

/** The choices a filter offers: what the repository has, what the loaded rows show, and `@me` where GitHub takes it. */
function optionsFor(chip: Chip, page: GithubPage | undefined, choices: GithubChoices | undefined): PickerOption[] {
  if (chip.id === "review") return REVIEW_CHOICES;
  if (chip.id === "checks") return CHECKS_CHOICES;
  if (chip.id === "sort") return SORT_CHOICES;

  const found = new Map<string, PickerOption>();
  const add = (value: string, color?: string) => {
    if (value !== "" && !found.has(value)) found.set(value, { value, label: value, color });
  };
  const items = page?.items ?? [];
  if (chip.id === "label") {
    for (const label of [...(choices?.labels ?? []), ...items.flatMap((item) => item.labels)]) add(label.name, label.color);
  } else if (chip.id === "milestone") {
    for (const milestone of choices?.milestones ?? []) add(milestone.title);
    for (const item of items) if (item.milestone) add(item.milestone.title);
  } else {
    add("@me");
    for (const item of items) for (const login of chip.id === "author" ? [item.author] : item.assignees.map((user) => user.login)) add(login);
    for (const user of choices?.people ?? []) add(user.login);
  }
  return [...found.values()];
}

function ChipButton({ chip, query, page, choices, onAction }: {
  chip: Chip;
  query: ListQuery;
  page: GithubPage | undefined;
  choices: GithubChoices | undefined;
  onAction: (action: QueryAction) => void;
}) {
  const options = useMemo(() => optionsFor(chip, page, choices), [chip, page, choices]);
  return (
    <Picker
      label={chip.id === "sort" ? "Sort by" : `Filter by ${chip.id}`}
      options={options}
      selected={query[chip.id]}
      none={ANY_LABELS[chip.id]}
      onPick={(value) => onAction({ type: "filter", field: chip.id, value })}
    >
      <Button
        variant="ghost"
        size="compact"
        className={cn(
          "max-w-full min-w-0 shrink gap-1 px-2 font-normal text-muted-foreground",
          chip.id !== "sort" && (chip.active ? "bg-row-active text-foreground" : "bg-row-hover"),
        )}
      >
        <span className="truncate">{chip.label}</span>
        <ChevronDown aria-hidden className="text-subtle-foreground" />
      </Button>
    </Picker>
  );
}

const ItemRow = memo(function ItemRow({ item, now, selected, onOpen }: {
  item: GithubItem;
  now: number;
  selected: boolean;
  onOpen: (item: GithubItem) => void;
}) {
  const style = stateStyle(item);
  const tag = item.kind === "pulls" ? reviewTag(item.review) : null;
  const checks = item.kind === "pulls" && item.checks !== null ? checkTone(item.checks) : null;
  return (
    <button
      type="button"
      onClick={() => onOpen(item)}
      aria-current={selected}
      className={cn(
        "flex w-full items-start gap-2.5 rounded-md px-2 py-2 text-left transition-colors",
        selected ? "bg-row-active" : "hover:bg-row-hover",
      )}
    >
      <span className="pt-0.5">
        <StateGlyph icon={style.icon} tone={style.tone} size={16} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-start gap-2">
          <span className="line-clamp-2 min-w-0 flex-1 text-sm leading-snug wrap-anywhere text-foreground">{item.title}</span>
          {item.comments > 0 || checks !== null ? (
            <span className="flex shrink-0 items-center gap-2 pt-px text-xs text-subtle-foreground">
              {item.comments > 0 ? (
                <span className="inline-flex items-center gap-1 tabular-nums">
                  <MessageSquare aria-hidden size={12} />
                  {item.comments}
                </span>
              ) : null}
              {checks === null ? null : <CheckGlyph tone={checks} />}
            </span>
          ) : null}
        </span>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-subtle-foreground">
          <span>{rowMeta(item, now)}</span>
          {item.draft ? <Tag>Draft</Tag> : null}
          {tag ? <span className={TONE_TEXT[tag.tone]}>{tag.label}</span> : null}
          {item.labels.slice(0, 3).map((label) => (
            <LabelDot key={label.id || label.name} label={label} />
          ))}
          {item.labels.length > 3 ? <span>+{item.labels.length - 3}</span> : null}
        </span>
      </span>
    </button>
  );
});

/** Seven rows of what a row looks like, pulsing while the first page is on its way. */
function ListSkeleton() {
  return (
    <div aria-hidden className="animate-pulse">
      {Array.from({ length: 7 }, (_, index) => (
        <div key={index} className="flex items-start gap-2.5 px-3 py-2.5">
          <div className="size-3.5 shrink-0 rounded-full bg-muted" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <div className="h-2.5 rounded-xs bg-muted" style={{ width: `${55 + (index % 3) * 12}%` }} />
            <div className="h-2 rounded-xs bg-muted" style={{ width: "35%" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

function EmptyList({ query, issuesEnabled }: { query: ListQuery; issuesEnabled: boolean | null }) {
  const off = query.kind === "issues" && issuesEnabled === false;
  return (
    <div className="py-10">
    <EmptyState
      lead={<Search size={16} />}
      title={off ? "Issues are turned off for this repository." : query.kind === "issues" ? "No issues match this search." : "No pull requests match this search."}
      text="Search with GitHub syntax, e.g. is:open label:bug author:@me"
    />
    </div>
  );
}

/** The destructive notice the pane shows instead of a list it could not read. */
export function ListError({ error }: { error: unknown }) {
  return (
    <div className="px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-2 rounded-md bg-destructive-subtle px-2.5 py-1.5 text-2sm text-destructive">
        <span className="font-semibold">Could not load</span>
        <span className="min-w-0 break-words">{messageOf(error)}</span>
      </div>
    </div>
  );
}
