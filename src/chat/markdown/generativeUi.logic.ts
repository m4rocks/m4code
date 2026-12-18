import { autoFixSpec, compileSpecStream, isNonEmptySpec, nestedToFlat, type Spec } from "@json-render/core";

const GENERATIVE_UI_LANGUAGES = new Set(["json-render", "spec", "jsonrender"]);

/** Fence languages that `ChatMarkdown` renders with `json-render` instead of a syntax-highlighted code block. */
export function isGenerativeUiLanguage(language: string): boolean {
  return GENERATIVE_UI_LANGUAGES.has(language.trim().toLowerCase());
}

export type ParsedGenerativeUi =
  | { kind: "spec"; spec: Spec; streaming: boolean }
  | { kind: "streaming" }
  | { kind: "invalid" };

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

function liftSingleTextChild(
  elements: Record<string, Record<string, unknown>>,
  el: Record<string, unknown>,
): string | null {
  const children = el.children;
  if (!Array.isArray(children) || children.length !== 1 || typeof children[0] !== "string") return null;
  const child = elements[children[0]];
  if (!isRecord(child) || child.type !== "Text" || !isRecord(child.props)) return null;
  const text = child.props.text;
  return typeof text === "string" ? text : null;
}

/**
 * Normalises common LLM prop aliases (e.g. `direction: "row"`, numeric `gap`, `Button`/`Badge` with a child `Text`,
 * `props.onPress` instead of `on.press`) so specs from any model render cleanly with `@json-render/shadcn`.
 */
function normalizeSpec(spec: Spec): Spec {
  const rawElements = spec.elements as unknown as Record<string, Record<string, unknown>>;
  const elements: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(rawElements)) {
    if (!isRecord(value)) continue;
    elements[key] = { ...value, props: isRecord(value.props) ? { ...value.props } : {} };
  }

  for (const el of Object.values(elements)) {
    const type = el.type;
    const props = el.props as Record<string, unknown>;

    if (type === "Stack") {
      if (props.direction === "row") props.direction = "horizontal";
      else if (props.direction === "column") props.direction = "vertical";
      const mappedGap = numericGap(props.gap);
      if (mappedGap !== undefined) props.gap = mappedGap;
    } else if (type === "Grid") {
      const mappedGap = numericGap(props.gap);
      if (mappedGap !== undefined) props.gap = mappedGap === "none" ? "sm" : mappedGap;
    } else if (type === "Badge") {
      if (props.variant === "error" || props.variant === "danger") props.variant = "destructive";
      else if (props.variant === "success" || props.variant === "info" || props.variant === "warning") {
        props.variant = "secondary";
      }
      if (typeof props.text !== "string") {
        const lifted = liftSingleTextChild(elements, el);
        if (lifted !== null) {
          props.text = lifted;
          el.children = [];
        }
      }
    } else if (type === "Button") {
      if (props.variant === "default") props.variant = "primary";
      else if (props.variant === "outline" || props.variant === "ghost") props.variant = "secondary";
      else if (props.variant === "destructive") props.variant = "danger";
      if (typeof props.label !== "string") {
        const lifted = liftSingleTextChild(elements, el);
        if (lifted !== null) {
          props.label = lifted;
          el.children = [];
        }
      }
      if (isRecord(props.onPress)) {
        const existingOn = isRecord(el.on) ? { ...el.on } : {};
        if (!existingOn.press) existingOn.press = props.onPress;
        el.on = existingOn;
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
  if (typeof candidate.root === "string" && isRecord(candidate.elements)) {
    spec = candidate as unknown as Spec;
  } else if (typeof candidate.type === "string") {
    spec = nestedToFlat(candidate);
  } else {
    return null;
  }
  const fixed = autoFixSpec(normalizeSpec(spec)).spec;
  return isNonEmptySpec(fixed) ? fixed : null;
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
      const parsed: unknown = JSON.parse(trimmed);
      const spec = finalizeSpec(parsed);
      if (spec !== null) return { kind: "spec", spec, streaming: false };
    } catch {
      // Fall through to JSONL patch stream or streaming check.
    }
  }

  // 2. JSONL RFC 6902 patch stream (progressive while streaming).
  const lines = trimmed.split(/\r?\n/);
  const looksLikePatchStream = lines.some((line) => /^\s*\{\s*"op"\s*:/.test(line));
  if (looksLikePatchStream) {
    try {
      const compiled = compileSpecStream<Record<string, unknown>>(trimmed);
      const lastLine = lines[lines.length - 1]?.trim() ?? "";
      let lastLineComplete = true;
      if (lastLine.length > 0) {
        try {
          JSON.parse(lastLine);
        } catch {
          lastLineComplete = false;
        }
      }
      const spec = finalizeSpec(compiled);
      if (spec !== null) {
        return { kind: "spec", spec, streaming: !lastLineComplete };
      }
      if (!lastLineComplete || typeof compiled.root === "string" || isRecord(compiled.elements)) {
        return { kind: "streaming" };
      }
    } catch {
      // Fall through to streaming/invalid classification.
    }
  }

  // 3. Incomplete JSON object still being streamed.
  if (trimmed.startsWith("{") && !trimmed.endsWith("}")) {
    return { kind: "streaming" };
  }

  return { kind: "invalid" };
}

const FOLLOW_UP_CONTAINERS = new Set(["Stack", "Grid", "Card"]);

function actionNamesOf(on: unknown): string[] {
  if (!isRecord(on)) return [];
  const names: string[] = [];
  for (const handler of Object.values(on)) {
    const list = Array.isArray(handler) ? handler : [handler];
    for (const item of list) {
      if (isRecord(item) && typeof item.action === "string") names.push(item.action);
    }
  }
  return names;
}

/**
 * Whether a `json-render` spec is solely standalone follow-up button(s) wired to `send_message` (with optional
 * layout containers like `Stack`, `Grid`, or `Card`). m4code provides native suggestion chips above the composer
 * for follow-ups, so follow-up-only generative UI blocks are suppressed to prevent duplication.
 */
export function isFollowUpOnlySpec(spec: Spec): boolean {
  const elements = spec.elements as unknown as Record<string, Record<string, unknown>>;
  if (!isRecord(elements) || typeof spec.root !== "string" || !isRecord(elements[spec.root])) return false;

  const visited = new Set<string>();
  const queue: string[] = [spec.root];
  let hasSendMessageButton = false;

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);

    const el = elements[id];
    if (!isRecord(el)) continue;
    const type = typeof el.type === "string" ? el.type : "";

    if (type === "Button") {
      const actions = actionNamesOf(el.on);
      if (actions.length === 0 || actions.some((action) => action !== "send_message")) return false;
      hasSendMessageButton = true;
    } else if (FOLLOW_UP_CONTAINERS.has(type)) {
      // Container wrapping follow-up buttons.
    } else {
      return false;
    }

    if (Array.isArray(el.children)) {
      for (const child of el.children) {
        if (typeof child === "string") queue.push(child);
      }
    }
  }

  return hasSendMessageButton;
}

/**
 * Removes individual `Button` elements wired solely to `send_message` from a rich `json-render` spec so no dead
 * follow-up button ever renders inside a card or widget.
 */
export function stripSendMessageButtons(spec: Spec): Spec {
  const rawElements = spec.elements as unknown as Record<string, Record<string, unknown>>;
  if (!isRecord(rawElements)) return spec;

  const removed = new Set<string>();
  for (const [id, el] of Object.entries(rawElements)) {
    if (!isRecord(el) || el.type !== "Button") continue;
    const actions = actionNamesOf(el.on);
    if (actions.length > 0 && actions.every((action) => action === "send_message")) {
      removed.add(id);
    }
  }
  if (removed.size === 0) return spec;

  const elements: Record<string, Record<string, unknown>> = {};
  for (const [id, el] of Object.entries(rawElements)) {
    if (removed.has(id) || !isRecord(el)) continue;
    if (Array.isArray(el.children)) {
      elements[id] = {
        ...el,
        children: el.children.filter((child) => typeof child !== "string" || !removed.has(child)),
      };
    } else {
      elements[id] = el;
    }
  }
  return { ...spec, elements: elements as unknown as Spec["elements"] };
}
