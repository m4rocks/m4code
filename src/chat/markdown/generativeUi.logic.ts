import { autoFixSpec, compileSpecStream, isNonEmptySpec, nestedToFlat, type Spec } from "@json-render/core";

type ParsedGenerativeUi =
  | { kind: "spec"; spec: Spec; streaming: boolean }
  | { kind: "streaming" }
  | { kind: "invalid" };

/** A spec's elements as the model wrote them: any of them may be missing a part or be the wrong shape. */
type LooseElements = Record<string, Record<string, unknown>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numericGap(value: unknown): string | undefined {
  if (typeof value !== "number") return undefined;
  if (value <= 0) return "none";
  if (value <= 2) return "sm";
  if (value <= 3) return "md";
  if (value <= 4) return "lg";
  return "xl";
}

/** Moves the words of an element whose one child is a `Text` into its own `prop`, when it has none of its own. */
function liftText(elements: LooseElements, el: Record<string, unknown>, props: Record<string, unknown>, prop: string): void {
  if (typeof props[prop] === "string" || !Array.isArray(el.children) || el.children.length !== 1) return;
  const child = typeof el.children[0] === "string" ? elements[el.children[0]] : undefined;
  if (!isRecord(child) || child.type !== "Text" || !isRecord(child.props) || typeof child.props.text !== "string") return;
  props[prop] = child.props.text;
  el.children = [];
}

/** What models write for a prop's value, and the value `@json-render/shadcn` takes, per element type and prop. */
const ALIASES: Record<string, { prop: string; values: ReadonlyMap<unknown, string> }> = {
  Stack: { prop: "direction", values: new Map([["row", "horizontal"], ["column", "vertical"]]) },
  Badge: {
    prop: "variant",
    values: new Map([["error", "destructive"], ["danger", "destructive"], ["success", "secondary"], ["info", "secondary"], ["warning", "secondary"]]),
  },
  Button: {
    prop: "variant",
    values: new Map([["default", "primary"], ["outline", "secondary"], ["ghost", "secondary"], ["destructive", "danger"]]),
  },
};

/**
 * Normalises common LLM prop aliases (e.g. `direction: "row"`, numeric `gap`, `Button`/`Badge` with a child `Text`,
 * `props.onPress` instead of `on.press`) so specs from any model render cleanly with `@json-render/shadcn`.
 */
function normalizeSpec(spec: Spec): Spec {
  const elements: LooseElements = {};
  for (const [key, value] of Object.entries(spec.elements as unknown as LooseElements)) {
    if (isRecord(value)) elements[key] = { ...value, props: isRecord(value.props) ? { ...value.props } : {} };
  }

  for (const el of Object.values(elements)) {
    const type = String(el.type);
    const props = el.props as Record<string, unknown>;
    const alias = Object.hasOwn(ALIASES, type) ? ALIASES[type]! : undefined;
    const meant = alias?.values.get(props[alias.prop]);
    if (alias !== undefined && meant !== undefined) props[alias.prop] = meant;

    if (type === "Stack" || type === "Grid") {
      const gap = numericGap(props.gap);
      if (gap !== undefined) props.gap = type === "Grid" && gap === "none" ? "sm" : gap;
    } else if (type === "Badge") {
      liftText(elements, el, props, "text");
    } else if (type === "Button") {
      liftText(elements, el, props, "label");
      if (isRecord(props.onPress)) {
        const on = isRecord(el.on) ? el.on : {};
        el.on = { ...on, press: on.press || props.onPress };
        delete props.onPress;
      }
    } else if (type === "Text" && typeof props.variant !== "string") {
      if (props.muted === true) props.variant = "muted";
      else if (props.size === "lg" || props.size === "xl") props.variant = "lead";
      else if (props.size === "sm" || props.size === "xs") props.variant = "caption";
    }
  }

  return { ...spec, elements: elements as unknown as Spec["elements"] };
}

function finalizeSpec(candidate: unknown): Spec | null {
  if (!isRecord(candidate)) return null;
  let spec: Spec;
  if (typeof candidate.root === "string" && isRecord(candidate.elements)) spec = candidate as unknown as Spec;
  else if (typeof candidate.type === "string") spec = nestedToFlat(candidate);
  else return null;
  const fixed = autoFixSpec(normalizeSpec(spec)).spec;
  return isNonEmptySpec(fixed) ? fixed : null;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses the body of a `json-render` / `spec` fence into a renderable `Spec`.
 *
 * Accepts:
 * 1. A complete flat `Spec` JSON object (`{ root, elements, state? }`),
 * 2. A nested element tree (`{ type, props?, children?, state? }`), or
 * 3. A JSONL stream of RFC 6902 patch lines (`{"op":"add","path":"/root","value":"..."}`), which compiles
 *    progressively while the agent is still streaming lines.
 */
export function parseGenerativeUiSpec(source: string): ParsedGenerativeUi {
  const trimmed = source.trim();
  if (trimmed.length === 0) return { kind: "streaming" };

  // 1. Complete JSON document (flat Spec or nested element tree).
  if (trimmed.startsWith("{")) {
    try {
      const spec = finalizeSpec(JSON.parse(trimmed));
      if (spec !== null) return { kind: "spec", spec, streaming: false };
    } catch {
      // Fall through to JSONL patch stream or streaming check.
    }
  }

  // 2. JSONL RFC 6902 patch stream (progressive while streaming).
  const lines = trimmed.split(/\r?\n/);
  if (lines.some((line) => /^\s*\{\s*"op"\s*:/.test(line))) {
    try {
      const compiled = compileSpecStream<Record<string, unknown>>(trimmed);
      const lastLineComplete = isJson(lines.at(-1)!);
      const spec = finalizeSpec(compiled);
      if (spec !== null) return { kind: "spec", spec, streaming: !lastLineComplete };
      if (!lastLineComplete || typeof compiled.root === "string" || isRecord(compiled.elements)) {
        return { kind: "streaming" };
      }
    } catch {
      // Fall through to streaming/invalid classification.
    }
  }

  // 3. Incomplete JSON object still being streamed.
  return { kind: trimmed.startsWith("{") && !trimmed.endsWith("}") ? "streaming" : "invalid" };
}

const FOLLOW_UP_CONTAINERS: readonly unknown[] = ["Stack", "Grid", "Card"];

/** Whether an element is a button that only sends a message, which m4code's native suggestion chips do instead. */
function isFollowUpButton(el: Record<string, unknown>): boolean {
  if (el.type !== "Button" || !isRecord(el.on)) return false;
  const actions = Object.values(el.on)
    .flat()
    .flatMap((handler) => (isRecord(handler) && typeof handler.action === "string" ? [handler.action] : []));
  return actions.length > 0 && actions.every((action) => action === "send_message");
}

/**
 * Whether a `json-render` spec is solely standalone follow-up button(s) wired to `send_message` (with optional
 * layout containers like `Stack`, `Grid`, or `Card`). m4code provides native suggestion chips above the composer
 * for follow-ups, so follow-up-only generative UI blocks are suppressed to prevent duplication.
 */
export function isFollowUpOnlySpec(spec: Spec): boolean {
  const elements = spec.elements as unknown as LooseElements;
  // A set visits what is added to it while it is walked, and each id once.
  const reached = new Set<unknown>([spec.root]);
  let buttons = 0;
  for (const id of reached) {
    const el = elements[String(id)];
    if (!isRecord(el)) continue;
    if (isFollowUpButton(el)) buttons += 1;
    else if (!FOLLOW_UP_CONTAINERS.includes(el.type)) return false;
    if (Array.isArray(el.children)) for (const child of el.children) if (typeof child === "string") reached.add(child);
  }
  return buttons > 0;
}

/**
 * Removes individual `Button` elements wired solely to `send_message` from a rich `json-render` spec so no dead
 * follow-up button ever renders inside a card or widget.
 */
export function stripSendMessageButtons(spec: Spec): Spec {
  const elements = Object.entries(spec.elements as unknown as LooseElements);
  const removed = new Set<unknown>(elements.filter(([, el]) => isFollowUpButton(el)).map(([id]) => id));
  if (removed.size === 0) return spec;
  const kept = elements
    .filter(([id]) => !removed.has(id))
    .map(([id, el]) => [id, Array.isArray(el.children) ? { ...el, children: el.children.filter((child) => !removed.has(child)) } : el]);
  return { ...spec, elements: Object.fromEntries(kept) as Spec["elements"] };
}
