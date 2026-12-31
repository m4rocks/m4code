import { Check, Copy, FileCode, Link as LinkIcon, WrapText } from "lucide-react";
import { Children, createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { LazyBoundary } from "@/components/LazyBoundary";
import { QuoteCard, ReferenceBadge } from "@/components/InlineBadge";
import { referenceFromHref, referenceLinks, type InlineReference } from "@/composer/editor/references.logic";
import { sentImage } from "@/composer/sentImages";
import { lazyPart } from "@/lib/lazyPart";
import { cn } from "@/lib/utils";
import { getPlatform } from "@/platform";
import { useShellLayout } from "@/shell/layout";

import { InThread, linkBase, openFile, useCopy } from "../actions";
import { DrawingUi } from "../parts";
import { stripSuggestionsFences } from "./suggestions.logic";
import { getCachedHighlight, highlightCode } from "./highlight";
import { faviconUrl, githubItem, isLocalFileHref, linkTarget } from "./link.logic";
import { DATA_IMAGE, MarkdownImage } from "./MarkdownImage";
import { isGenerativeUiLanguage, markdownBlocks } from "./markdown.logic";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useThemeMode } from "@/hooks/useThemeMode";

// The renderer and its components outweigh the rest of the conversation, and few replies draw UI; load on demand.
// One that cannot be fetched leaves the reply readable, with its code in the UI's place.
const GenerativeUi = lazyPart(() =>
  import("./GenerativeUi").then((m) => m.GenerativeUi, () => ({ fallback }: { code: string; fallback: ReactNode }) => fallback),
);

const REMARK_PLUGINS = [remarkGfm];

/**
 * Markdown for messages and thoughts: GFM, Shiki code blocks and a copy button on each block.
 *
 * The spacing is the old app's `styled_markdown`: a 1.6 line height, a paragraph gap wide enough to read as a pause,
 * lists that sit one step in from the text, a 3px muted rule for a quote, and code on the window's darker surface.
 * Sizes come from the container (`text-[15px]` for messages, `text-[13px]` under a thought), so the same renderer
 * serves both.
 */

function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node !== null && "props" in node) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
}

/** Whether the window is narrow, read once by `ChatMarkdown` for every code block in it. */
const Narrow = createContext(false);

function FencedCode({ language, code }: { language: string; code: string }) {
  const theme = useThemeMode();
  const streaming = useContext(Streaming) !== false;
  const cached = getCachedHighlight(code, language, theme);
  const [highlighted, setHighlighted] = useState<{ code: string; look: string; html: string; settled: boolean } | null>(null);
  const look = `${theme}\u0000${language}`;
  const [copied, copy] = useCopy(code);
  // A phone has no room to scroll a line sideways beside the page itself.
  const narrow = useContext(Narrow);
  const [chosen, setWrap] = useState<boolean | null>(null);
  const wrap = chosen ?? narrow;

  useEffect(() => {
    if (cached !== null) return;
    // The colors already match this code and look: resolving the state must not schedule another pass. While
    // streaming stops at any matching colors; once streaming ends, run one final pass so the result is cached.
    if (
      highlighted !== null &&
      highlighted.look === look &&
      highlighted.code === code &&
      (streaming || highlighted.settled)
    ) return;
    const superseded = new AbortController();
    const start = () => {
      highlightCode(code, language, theme, superseded.signal, !streaming).then(
        (html) => setHighlighted({ code, look, html, settled: !streaming }),
        // It stays plain.
        () => undefined,
      );
    };
    // Highlight the first paint immediately; debounce subsequent streaming updates while keeping the prior colors.
    if (!streaming || highlighted === null || highlighted.look !== look) {
      start();
      return () => superseded.abort();
    }
    const timer = window.setTimeout(start, 180);
    return () => {
      window.clearTimeout(timer);
      superseded.abort();
    };
  }, [cached, code, look, language, theme, streaming, highlighted]);

  // Code still streaming in keeps the last version highlighted, a few characters behind, rather than losing its colors
  // with every word.
  const html = cached ?? (highlighted?.look === look && code.startsWith(highlighted.code) ? highlighted.html : null);

  return (
    <div className="my-4 flex flex-col overflow-hidden rounded-lg bg-card">
      <div className="flex items-center justify-between gap-2 bg-card-header px-3 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-2sm text-muted-foreground">{language}</span>
        <button
          type="button"
          aria-label="Wrap long lines"
          title="Wrap long lines"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
          className={cn("flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:text-foreground focus-visible:text-foreground", wrap ? "text-foreground" : "text-subtle-foreground")}
        >
          <WrapText className="size-3.5" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={copied ? "Copied" : "Copy code"}
          title={copied ? "Copied" : "Copy code"}
          onClick={copy}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-subtle-foreground transition-colors hover:text-foreground focus-visible:text-foreground"
        >
          {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        </button>
      </div>
      {html ? (
        <div
          className={cn("overflow-x-auto py-2.5 pr-3 font-mono text-2sm leading-[1.55] [&_code]:bg-transparent! [&_pre]:m-0 [&_pre]:bg-transparent! [&_pre]:px-3", wrap ? "[&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere" : "[mask-image:linear-gradient(to_right,black_calc(100%-1.25rem),transparent)]")}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className={cn("overflow-x-auto px-3 py-2.5 font-mono text-2sm leading-[1.55]", wrap && "whitespace-pre-wrap wrap-anywhere")}>
          {code}
        </pre>
      )}
    </div>
  );
}

function CodeFence({ children, allowGenerativeUi = true }: { children?: ReactNode; allowGenerativeUi?: boolean }) {
  const child = Array.isArray(children) ? children[0] : children;
  if (typeof child === "object" && child !== null && "props" in child) {
    const props = child.props as { className?: string; children?: ReactNode };
    const language = /language-([\w+#.-]+)/.exec(props.className ?? "")?.[1] ?? "text";
    const code = textOf(props.children).replace(/\n$/, "");
    const plain = <FencedCode language={language} code={code} />;
    if (!allowGenerativeUi || !isGenerativeUiLanguage(language)) return plain;
    return (
      <LazyBoundary fallback={<DrawingUi />}>
        <GenerativeUi code={code} fallback={plain} />
      </LazyBoundary>
    );
  }
  return (
    <pre className="my-4 overflow-x-auto rounded-lg bg-card px-3 py-2.5 font-mono text-2sm">
      {children}
    </pre>
  );
}

function LinkFavicon({ href }: { href: string }) {
  const src = faviconUrl(href);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (src === null || failedSrc === src) {
    return <LinkIcon aria-hidden className="mr-1 inline size-[0.9em] align-[-0.1em]" />;
  }
  return (
    <img
      src={src}
      alt=""
      aria-hidden
      referrerPolicy="no-referrer"
      loading="lazy"
      decoding="async"
      draggable={false}
      onError={() => setFailedSrc(src)}
      className="mr-1 inline size-[0.9em] align-[-0.1em] rounded-xs object-contain"
    />
  );
}

/** Keeps a link's leading icon glued to a short leading prefix so wraps never orphan the icon without overflowing long tokens. */
const LEAD_TOKEN = /^(\s*\S{1,12})([\s\S]*)$/;

function glueIcon(icon: ReactNode, children: ReactNode): ReactNode {
  if (typeof children === "string") {
    const match = LEAD_TOKEN.exec(children);
    if (match === null) return <>{icon}<Prose>{children}</Prose></>;
    return (
      <>
        <span className="whitespace-nowrap">{icon}<Prose>{match[1]}</Prose></span>
        {match[2] ? <Prose>{match[2]}</Prose> : null}
      </>
    );
  }
  const items = Children.toArray(children);
  if (items.length === 0) return icon;
  const [first, ...rest] = items;
  if (typeof first === "string") {
    const match = LEAD_TOKEN.exec(first);
    if (match !== null) {
      return (
        <>
          <span className="whitespace-nowrap">{icon}<Prose>{match[1]}</Prose></span>
          {match[2] ? <Prose>{match[2]}</Prose> : null}
          {rest.length > 0 ? <Prose>{rest}</Prose> : null}
        </>
      );
    }
  }
  return <>{icon}<Prose>{children}</Prose></>;
}

const Anchor: NonNullable<Components["a"]> = ({ node: _node, href, children, ...props }) => {
  // A link with nowhere to go — another scheme, or a path with no conversation to resolve it against — reads as
  // plain text instead of a link that swallows the click.
  const target = linkTarget(href ?? "", linkBase(useContext(InThread)).cwd);
  if (target.kind === "none") {
    return <span className="text-foreground"><Prose>{children}</Prose></span>;
  }
  const icon =
    target.kind === "file" ? (
      <FileCode aria-hidden className="mr-1 inline size-[0.9em] align-[-0.1em]" />
    ) : (
      <LinkFavicon href={target.href} />
    );
  return (
    <a
      {...props}
      href={href}
      className="text-foreground underline underline-offset-2 hover:text-muted-foreground"
    >
      {glueIcon(icon, children)}
    </a>
  );
};

/** Whether the words around are still being written: `held` while they are only those that were here from the start. */
const Streaming = createContext<false | "held" | "growing">(false);

/** One word of a growing reply. It fades in as it is written, and never for being drawn again: a reply opened or
 * scrolled back to halfway through is simply there. */
function Word({ enter, children }: { enter: (word: HTMLSpanElement | null) => void; children: string }) {
  const held = useContext(Streaming) === "held";
  const [written] = useState(!held);
  return <span ref={written ? enter : undefined} className={written ? "reply-word" : undefined}>{children}</span>;
}

// Keep each word mounted as tokens extend it. Markdown elements (especially code and
// references) retain their own renderers, and completed replies go back to plain text.
function Prose({ children }: { children: ReactNode }) {
  const streaming = useContext(Streaming);
  // A chunk may bring several words at once. Stagger only newly mounted spans
  // and cap the delay so a long paste never leaves the reader waiting.
  const nextWord = useRef(0);
  const stagger = useCallback((word: HTMLSpanElement | null) => {
    if (!word) return;
    const now = performance.now();
    const delay = Math.min(120, Math.max(0, nextWord.current - now));
    word.style.animationDelay = `${delay}ms`;
    nextWord.current = now + delay + 24;
  }, []);
  if (!streaming) return children;
  return Children.map(children, (child) => {
    if (typeof child !== "string") return child;
    const parts = child.split(/(\s+)/);
    // Avoid mounting hundreds of per-word fiber/DOM nodes on large streaming paragraphs or pastes.
    if (parts.length > 400) return child;
    return parts.map((part, index) =>
      index % 2 || !part ? part : <Word enter={stagger} key={index}>{part}</Word>,
    );
  });
}

/** Markdown's own element with the reader's words in it, and nothing else of what the agent wrote. */
const prose = (Tag: "strong" | "em" | "h1" | "h2" | "h3", className?: string) =>
  function ProseElement({ children }: { children?: ReactNode }) {
    return <Tag className={className}><Prose>{children}</Prose></Tag>;
  };

const components: Components = {
  pre: ({ node: _node, children }) => <CodeFence>{children}</CodeFence>,
  code: ({ node: _node, children, ...props }) => (
    <code
      {...props}
      className="rounded-xs bg-secondary px-1 py-px font-mono text-[0.92em] text-foreground"
    >
      {children}
    </code>
  ),
  p: ({ node: _node, children, ...props }) => (
    <p className="my-4 leading-[1.6] first:mt-0 last:mb-0" {...props}><Prose>{children}</Prose></p>
  ),
  a: (props) => {
    const reference = referenceFromHref(props.href ?? "");
    return reference === null ? <Anchor {...props} /> : <SentBadge reference={reference} />;
  },
  strong: prose("strong"),
  em: prose("em"),
  ul: ({ node: _node, ...props }) => (
    <ul className="my-4 list-disc space-y-1 pl-[1.1em] marker:text-inherit" {...props} />
  ),
  ol: ({ node: _node, ...props }) => (
    <ol className="my-4 list-decimal space-y-1 pl-[1.4em] marker:text-inherit" {...props} />
  ),
  li: ({ node: _node, children, ...props }) => <li className="leading-[1.6]" {...props}><Prose>{children}</Prose></li>,
  h1: prose("h1", "mt-4 mb-2 text-[1.3em] leading-[1.35] font-semibold"),
  h2: prose("h2", "mt-4 mb-2 text-[1.15em] leading-[1.4] font-semibold"),
  h3: prose("h3", "mt-3 mb-1.5 text-[1.05em] leading-[1.4] font-semibold"),
  blockquote: ({ node: _node, ...props }) => (
    <blockquote {...props} className="my-4 border-l-[3px] border-muted-foreground pl-4 text-muted-foreground" />
  ),
  hr: ({ node: _node, ...props }) => <hr {...props} className="my-4 border-border" />,
  table: ({ node: _node, ...props }) => (
    <div className="my-4 overflow-x-auto">
      <table {...props} className="w-full border-collapse text-[0.92em]" />
    </div>
  ),
  th: ({ node: _node, ...props }) => (
    <th {...props} className="border border-border bg-card px-2 py-1 text-left font-medium text-foreground" />
  ),
  td: ({ node: _node, ...props }) => <td {...props} className="border border-border px-2 py-1 align-top" />,
  img: ({ node: _node, src, alt }) => <MarkdownImage src={src} alt={alt ?? ""} />,
};

/**
 * The session a sent message belongs to, and the files it went out with once the host has said which: its images are
 * looked up among those, else in what this device remembers sending (`composer/sentImages.ts`).
 */
const SentIn = createContext<{ threadId: string; images: Map<string, string> | null } | null>(null);

function SentBadge({ reference }: { reference: InlineReference }) {
  const sentIn = useContext(SentIn);
  const threadId = sentIn?.threadId ?? null;
  const image =
    sentIn !== null && reference.kind === "attachment" && reference.index !== null
      ? sentImage(sentIn.threadId, reference.index, reference.name, sentIn.images)
      : null;
  return (
    <ReferenceBadge
      reference={reference}
      picture={image === null || threadId === null ? undefined : { preview: image.preview, attachment: { threadId, id: image.id } }}
    />
  );
}

/**
 * A message the user sent: the references the composer drew as badges come back as badges (`referenceLinks` carries
 * them as links), and a quote is the card a citation is in the composer.
 */
const sentComponents: Components = {
  ...components,
  pre: ({ node: _node, children }) => <CodeFence allowGenerativeUi={false}>{children}</CodeFence>,
  blockquote: ({ children }) => {
    // The newlines markdown leaves between a quote's paragraphs would be lines of their own in the card, which keeps
    // the composer's plain-text quote's line breaks.
    const blocks = Children.toArray(children).filter((child) => typeof child !== "string" || child.trim() !== "");
    return <QuoteCard title={textOf(children).trim()}>{blocks}</QuoteCard>;
  },
};

/** Allow inline `data:image/` URLs, reference links and local files (`file://`, `C:/…`) alongside standard web URLs. */
function markdownUrlTransform(url: string): string {
  if (referenceFromHref(url) !== null) return url;
  if (DATA_IMAGE.test(url)) return url;
  if (isLocalFileHref(url)) return url;
  return defaultUrlTransform(url);
}

/**
 * Links leave the app through the platform seam for a URL, and become an editor tab for a path the agent wrote:
 * the desktop window refuses anything that is not http(s), so `src/foo.ts:42` would otherwise do nothing at all.
 */
function handleLinkClick(event: MouseEvent<HTMLElement>, threadId: string | null): void {
  const anchor = (event.target as HTMLElement | null)?.closest("a");
  const href = anchor?.getAttribute("href");
  if (!href) return;
  const { cwd, hostId } = linkBase(threadId);
  const target = linkTarget(href, cwd);
  if (target.kind === "none") return;
  event.preventDefault();
  if (target.kind === "file") {
    openFile(target.path, hostId);
    return;
  }
  const item = githubItem(target.href);
  if (item && cwd !== null) {
    useShellLayout.getState().openSplit({ kind: "github", cwd, repo: item.repo, item: { pull: item.pull, number: item.number } });
    return;
  }
  void getPlatform()
    .then((platform) => platform.openExternal(target.href))
    .catch(() => undefined);
}

export const ChatMarkdown = memo(function ChatMarkdown({
  text: source,
  streaming = false,
  sentIn = null,
  sentImages = null,
  className,
}: {
  text: string;
  streaming?: boolean;
  /** For the user's own message, the session it was sent in: its references and quotes are drawn as the composer drew them. */
  sentIn?: string | null;
  /** The ids of that message's own images, by `imageKey`. */
  sentImages?: Map<string, string> | null;
  className?: string;
}) {
  const sent = sentIn !== null;
  const inThread = useContext(InThread);
  const text = sent ? referenceLinks(source) : referenceLinks(stripSuggestionsFences(source), { strictFiles: true });
  // One renderer per top-level block, each skipped while its text holds: a streaming reply re-parses only the block
  // still growing. react-markdown renders a fragment, so the blocks' elements stay direct children of this element and
  // its `first:` and `last:` spacing still applies. The split is kept across renders that draw the same text.
  const blocks = useMemo(() => markdownBlocks(text), [text]);
  const [opening] = useState(source);
  const sentWith = useMemo(() => (sentIn === null ? null : { threadId: sentIn, images: sentImages }), [sentIn, sentImages]);
  const narrow = useNarrow();
  return (
    <SentIn.Provider value={sentWith}>
      <Narrow.Provider value={narrow}>
        <div
          onClick={(event) => handleLinkClick(event, inThread)}
          className={cn("min-w-0 text-base leading-[1.6] break-words text-foreground select-text", className)}
        >
          {blocks.map((block, index) => (
            <MarkdownBlock key={index} text={block} sent={sent} streaming={streaming && index === blocks.length - 1 && (source === opening ? "held" : "growing")} />
          ))}
        </div>
      </Narrow.Provider>
    </SentIn.Provider>
  );
});

const MarkdownBlock = memo(function MarkdownBlock({
  text,
  sent,
  streaming,
}: {
  text: string;
  sent: boolean;
  streaming: false | "held" | "growing";
}) {
  return (
    <Streaming.Provider value={streaming}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={sent ? sentComponents : components}
        urlTransform={markdownUrlTransform}
      >
        {text}
      </ReactMarkdown>
    </Streaming.Provider>
  );
});
