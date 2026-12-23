import { Plus } from "lucide-react";
import { Fragment, type ReactElement, type ReactNode } from "react";

import type { GithubUser } from "@/protocol/GithubUser";
import { Button } from "@/ui/button";

import { reviewStyle } from "../pane.logic";
import { Avatar, LabelDot, StateGlyph } from "../parts";
import { Picker, type PickerOption } from "../Picker";
import { useOpenItem } from "./actions";

const people = (users: GithubUser[] | undefined): PickerOption[] => (users ?? []).map(({ login }) => ({ value: login, label: login }));

type Wrap = (trigger: ReactElement) => ReactNode;

interface Property {
  label: string;
  /** What it is set to, or null while it is empty. */
  value: ReactNode;
  /** Puts the list of choices around its button; null when the viewer may not change it. */
  pick: Wrap | null;
}

/** Labels, people and milestone: a quiet line for each one that is set, then one line to add the others. */
export function Properties() {
  const { detail, repo, choices, change } = useOpenItem();
  const { item, pr } = detail;
  const editable = repo.info.canTriage;
  const reviewers = pr
    ? [
        ...pr.reviews,
        ...pr.requested.filter((who) => !pr.reviews.some((review) => review.who === who)).map((who) => ({ who, state: "REQUESTED" })),
      ]
    : [];
  // Only people can be asked here; a team that was asked shows and stays.
  const asked = (pr?.requested ?? []).filter((who) => choices?.people.some((person) => person.login === who));

  const labels: Property = {
    label: "Labels",
    value: item.labels.length > 0 ? item.labels.map((label) => <LabelDot key={label.id || label.name} label={label} />) : null,
    pick: (trigger) => (
      <Picker
        label="Labels"
        options={(choices?.labels ?? []).map(({ name, color }) => ({ value: name, label: name, color }))}
        selected={item.labels.map((label) => label.name)}
        onCommit={(names) => void change({ type: "labels", names })}
      >{trigger}</Picker>
    ),
  };
  const assignees: Property = {
    label: "Assignees",
    value: item.assignees.length > 0 ? item.assignees.map(({ login }) => (
      <span key={login} className="flex items-center gap-1.5"><Avatar login={login} size={16} />{login}</span>
    )) : null,
    pick: (trigger) => (
      <Picker
        label="Assignees"
        options={people(choices?.people)}
        selected={item.assignees.map((user) => user.login)}
        onCommit={(logins) => void change({ type: "assignees", logins })}
      >{trigger}</Picker>
    ),
  };
  const review: Property = {
    label: "Reviewers",
    value: reviewers.length > 0 ? reviewers.map((reviewer) => {
      const { icon, tone } = reviewStyle(reviewer.state);
      return <span key={reviewer.who} className="flex items-center gap-1.5"><StateGlyph icon={icon} tone={tone} size={13} />{reviewer.who}</span>;
    }) : null,
    pick: item.state !== "open" ? null : (trigger) => (
      <Picker
        label="Reviewers"
        // GitHub refuses the author.
        options={people(choices?.people).filter((person) => person.value !== item.author)}
        selected={asked}
        onCommit={(next) => void change({
          type: "reviewers",
          add: next.filter((who) => !asked.includes(who)),
          remove: asked.filter((who) => !next.includes(who)),
        })}
      >{trigger}</Picker>
    ),
  };
  const milestone: Property = {
    label: "Milestone",
    value: item.milestone?.title ?? null,
    pick: (trigger) => (
      <Picker
        label="Milestone"
        options={(choices?.milestones ?? []).map(({ number, title }) => ({ value: String(number), label: title }))}
        selected={item.milestone === null ? "" : String(item.milestone.number)}
        none="No milestone"
        onPick={(value) => void change({ type: "milestone", number: value === "" ? null : Number(value) })}
      >{trigger}</Picker>
    ),
  };

  const all = pr ? [labels, assignees, review, milestone] : [labels, assignees, milestone];
  const empty = editable ? all.filter((property) => property.value === null && property.pick !== null) : [];
  return (
    <div className="flex flex-col">
      {all.filter((property) => property.value !== null).map((property) => (
        <Line key={property.label} {...property} pick={editable ? property.pick : null} />
      ))}
      {empty.length > 0 && (
        <div className="flex flex-wrap">
          {empty.map(({ label, pick }) => (
            <Fragment key={label}>
              {pick!(
                <Button variant="ghost" size="xs" aria-label={`Add ${label.toLowerCase()}`} className="h-7 px-2 text-[13px] font-normal text-subtle-foreground">
                  <Plus aria-hidden />
                  {label}
                </Button>,
              )}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

function Line({ label, value, pick }: Property) {
  const content = (
    <>
      <span className="w-20 shrink-0 text-subtle-foreground">{label}</span>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 wrap-anywhere">{value}</span>
    </>
  );
  const look = "flex w-full items-start justify-start gap-2 px-2 py-1 text-left text-[13px] leading-5 font-normal whitespace-normal text-foreground max-md:items-center";
  if (!pick) return <div className={look}>{content}</div>;
  return pick(<Button variant="ghost" aria-label={`Change ${label.toLowerCase()}`} className={`${look} h-auto`}>{content}</Button>);
}
