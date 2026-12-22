import { Check, Copy, FileCode, Link as LinkIcon, WrapText } from "lucide-react";
import { Children, createContext, memo, Suspense, useCallback, useContext, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { ImageViewer } from "@/components/ImageViewer";
import { QuoteCard, ReferenceBadge } from "@/components/InlineBadge";
import { referenceFromHref, referenceLinks, type InlineReference } from "@/composer/editor/references.logic";
import { sentImage } from "@/composer/sentImages";
import { cn } from "@/lib/utils";
import { lazyWarm } from "@/lib/warm";
import { getPlatform } from "@/platform";
import { useImageFile } from "@/hooks/useImageFile";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";
import { useShellLayout } from "@/shell/layout";

import { copyText, openFile } from "../actions";
import { stripSuggestionsFences } from "./suggestions.logic";
import { getCachedHighlight, highlightCode } from "./highlight";
import { githubItem, isLocalFileHref, linkTarget } from "./link.logic";
import { isGenerativeUiLanguage, markdownBlocks } from "./markdown.logic";
import { useNarrow } from "@/hooks/useMediaQuery";
import { useThemeMode } from "@/hooks/useThemeMode";

const REMARK_PLUGINS = [remarkGfm];

// Few messages draw UI and its libraries are large, so they load once the app is idle, not with every conversation.
const GenerativeUi = lazyWarm(() => import("./GenerativeUi").then((m) => m.GenerativeUi));

const DRAWING = (
  <div
    role="status"
    aria-label="Rendering UI"
    className="my-4 flex items-center gap-2 rounded-lg bg-card px-3.5 py-2.5 text-[13px] text-muted-foreground"
  >
    <span className="shimmer">Drawing UI…</span>
  </div>
);

/**
 * Markdown for messages and thoughts: GFM, Shiki code blocks and a copy button on each block.
 *
 * The spacing is the old app's `styled_markdown`: a 1.6 line height, a paragraph gap wide enough to read as a pause,
 * lists that sit one step in from the text, a 3px muted rule for a quote, and code on the window's darker surface.
 * Sizes come from the container (`text-[15px]` for messages, `text-[13px]` under a thought), so the same renderer
 * serves both.
 */

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "props" in node) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
}

function FencedCode({ language, code }: { language: string; code: string }) {
  const theme = useThemeMode();
  const cached = getCachedHighlight(code, language, theme);
  const [highlighted, setHighlighted] = useState<{ code: string; look: string; html: string } | null>(null);
  const look = `${theme}\u0000${language}`;
  const [copied, setCopied] = useState(false);
  // A phone has no room to scroll a line sideways beside the page itself.
  const narrow = useNarrow();
  const [chosen, setWrap] = useState<boolean | null>(null);
  const wrap = chosen ?? narrow;

  useEffect(() => {
    if (cached !== null) return;
    const superseded = new AbortController();
    highlightCode(code, language, theme, superseded.signal).then(
      (html) => setHighlighted({ code, look, html }),
      // It stays plain.
      () => undefined,
    );
    return () => superseded.abort();
  }, [cached, code, look, language, theme]);

  // Code still streaming in keeps the last version highlighted, a few characters behind, rather than losing its colors
  // with every word.
  const html = cached ?? (highlighted?.look === look && code.startsWith(highlighted.code) ? highlighted.html : null);

  return (
    <div className="my-4 flex flex-col overflow-hidden rounded-lg bg-card">
      <div className="flex items-center justify-between gap-2 bg-card-header px-3.5 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-muted-foreground">{language}</span>
        <button
          type="button"
          aria-label="Wrap long lines"
          title="Wrap long lines"
          aria-pressed={wrap}
          onClick={() => setWrap(!wrap)}
          className={cn("flex size-7 shrink-0 items-center justify-center rounded-md transition-colors hover:text-foreground focus-visible:text-foreground", wrap ? "text-foreground" : "text-subtle-foreground")}
        >
          <WrapText className="size-[13.5px]" aria-hidden />
        </button>
        <button
          type="button"
          aria-label={copied ? "Copied" : "Copy code"}
          title={copied ? "Copied" : "Copy code"}
          onClick={() => {
            copyText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-subtle-foreground transition-colors hover:text-foreground focus-visible:text-foreground"
        >
          {copied ? (
            <Check className="size-[13.5px]" aria-hidden />
          ) : (
            <Copy className="size-[13.5px]" aria-hidden />
          )}
        </button>
      </div>
      {html ? (
        <div
          className={cn("overflow-x-auto py-2.5 pr-3.5 font-mono text-[13px] leading-[1.55] [&_code]:bg-transparent! [&_pre]:m-0 [&_pre]:bg-transparent! [&_pre]:px-3.5", wrap ? "[&_pre]:whitespace-pre-wrap [&_pre]:wrap-anywhere" : "[mask-image:linear-gradient(to_right,black_calc(100%-1.25rem),transparent)]")}
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className={cn("overflow-x-auto px-3.5 py-2.5 font-mono text-[13px] leading-[1.55]", wrap && "whitespace-pre-wrap wrap-anywhere")}>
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
    if (allowGenerativeUi && isGenerativeUiLanguage(language)) {
      return (
        <Suspense fallback={DRAWING}>
          <GenerativeUi code={code} drawing={DRAWING} fallback={<FencedCode language={language} code={code} />} />
        </Suspense>
      );
    }
    return <FencedCode language={language} code={code} />;
  }
  return (
    <pre className="my-4 overflow-x-auto rounded-lg bg-card px-3.5 py-2.5 font-mono text-[13px]">
      {children}
    </pre>
  );
}

const Anchor: NonNullable<Components["a"]> = ({ node: _node, href, children, ...props }) => {
  // A link with nowhere to go — another scheme, or a path with no conversation to resolve it against — reads as
  // plain text instead of a link that swallows the click.
  const target = linkTarget(href ?? "", selectedCwd());
  if (target.kind === "none") {
    return <span className="text-foreground"><Prose>{children}</Prose></span>;
  }
  return (
    <a
      {...props}
      href={href}
      className="text-foreground underline underline-offset-2 hover:text-muted-foreground"
    >
      {target.kind === "file" ? <FileCode aria-hidden className="mr-1 inline size-[0.9em] align-[-0.1em]" /> : <LinkIcon aria-hidden className="mr-1 inline size-[0.9em] align-[-0.1em]" />}
      <Prose>{children}</Prose>
    </a>
  );
};

const Streaming = createContext(false);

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
    return child.split(/(\s+)/).map((part, index) =>
      index % 2 || !part ? part : <span ref={stagger} className="reply-word" key={index}>{part}</span>,
    );
  });
}

const components: Components = {
  pre: ({ node: _node, children }) => <CodeFence>{children}</CodeFence>,
  code: ({ node: _node, children, ...props }) => (
    <code
      {...props}
      className="rounded-[4px] bg-secondary px-[5px] py-[1px] font-mono text-[0.92em] text-foreground"
    >
      {children}
    </code>
  ),
  p: ({ node: _node, children, ...props }) => (
    <p className="my-4 leading-[1.6] first:mt-0 last:mb-0" {...props}><Prose>{children}</Prose></p>
  ),
  a: Anchor,
  strong: ({ children }) => <strong><Prose>{children}</Prose></strong>,
  em: ({ children }) => <em><Prose>{children}</Prose></em>,
  ul: ({ node: _node, ...props }) => (
    <ul className="my-4 list-disc space-y-1 pl-[1.1em] marker:text-inherit" {...props} />
  ),
  ol: ({ node: _node, ...props }) => (
    <ol className="my-4 list-decimal space-y-1 pl-[1.4em] marker:text-inherit" {...props} />
  ),
  li: ({ node: _node, children, ...props }) => <li className="leading-[1.6]" {...props}><Prose>{children}</Prose></li>,
  h1: ({ children }) => <h1 className="mt-4 mb-2 text-[1.3em] leading-[1.35] font-semibold"><Prose>{children}</Prose></h1>,
  h2: ({ children }) => <h2 className="mt-4 mb-2 text-[1.15em] leading-[1.4] font-semibold"><Prose>{children}</Prose></h2>,
  h3: ({ children }) => <h3 className="mt-3 mb-1.5 text-[1.05em] leading-[1.4] font-semibold"><Prose>{children}</Prose></h3>,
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

function localImagePathOf(src: string | undefined): string | null {
  if (!src) return null;
  const target = linkTarget(src, selectedCwd());
  return target.kind === "file" ? target.path : null;
}

function isDirectImageUrl(src: string | undefined): boolean {
  if (!src) return false;
  return /^https?:\/\//i.test(src) || /^data:image\/(?:png|jpe?g|gif|webp|bmp|ico|avif|svg\+xml);/i.test(src);
}

/** Web images the reader asked for, so one scrolled out of view and back does not ask again. */
const shownRemote = new Set<string>();

/** The site a web image would come from; `null` for one that needs no request. */
function remoteImageHost(src: string | undefined): string | null {
  if (!src || !/^https?:\/\//i.test(src)) return null;
  try {
    return new URL(src).host;
  } catch {
    return null;
  }
}

function MarkdownImage({ src, alt }: { src?: string; alt: string }) {
  const [open, setOpen] = useState(false);
  const [asked, setAsked] = useState<string | null>(null);
  const localPath = localImagePathOf(src);
  const loaded = useImageFile(localPath);
  const resolvedSrc = localPath !== null ? loaded?.url : isDirectImageUrl(src) ? src : null;
  if (!resolvedSrc) {
    return alt ? <span className="text-[13px] text-muted-foreground">{alt}</span> : null;
  }
  // Loading a web image tells its site that this was read, and its address can carry what the agent read elsewhere.
  const site = remoteImageHost(src);
  if (site !== null && asked !== resolvedSrc && !shownRemote.has(resolvedSrc)) {
    return (
      <button
        type="button"
        title={resolvedSrc}
        onClick={() => {
          shownRemote.add(resolvedSrc);
          setAsked(resolvedSrc);
        }}
        className="my-1 inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-[6px] bg-card px-2 py-1 align-middle text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <span className="truncate">{alt ? `Show image “${alt}”` : "Show image"} from {site}</span>
      </button>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={alt ? `View image: ${alt}` : "View image"}
        className="my-2 inline-flex max-w-[200px] cursor-pointer items-center overflow-hidden rounded-[6px] bg-card align-middle transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <img
          src={resolvedSrc}
          alt={alt}
          loading="lazy"
          draggable={false}
          className="max-h-[120px] max-w-[200px] object-contain"
        />
      </button>
      <ImageViewer
        open={open}
        onOpenChange={setOpen}
        src={resolvedSrc}
        alt={alt}
        className="w-auto max-w-[90vw] p-2 sm:max-w-[90vw]"
        imageClassName="max-h-[85vh] max-w-full rounded-[6px] object-contain"
      />
    </>
  );
}

/**
 * A message the user sent: the references the composer drew as badges come back as badges (`referenceLinks` carries
 * them as links), and a quote is the card a citation is in the composer.
 */
/** The session a sent message belongs to, which its images are looked up in (`composer/sentImages.ts`). */
const SentIn = createContext<string | null>(null);

function SentBadge({ reference }: { reference: InlineReference }) {
  const threadId = useContext(SentIn);
  const image =
    threadId !== null && reference.kind === "attachment" && reference.index !== null
      ? sentImage(threadId, reference.index, reference.name)
      : null;
  return (
    <ReferenceBadge
      reference={reference}
      picture={image === null || threadId === null ? undefined : { preview: image.preview, attachment: { threadId, id: image.id } }}
    />
  );
}

const sentComponents: Components = {
  ...components,
  pre: ({ node: _node, children }) => <CodeFence allowGenerativeUi={false}>{children}</CodeFence>,
  a: (props) => {
    const reference = referenceFromHref(props.href ?? "");
    return reference === null ? <Anchor {...props} /> : <SentBadge reference={reference} />;
  },
  blockquote: ({ node, children }) => {
    void node;
    // The newlines markdown leaves between a quote's paragraphs would be lines of their own in the card, which keeps
    // the composer's plain-text quote's line breaks.
    const blocks = Children.toArray(children).filter((child) => typeof child !== "string" || child.trim() !== "");
    return <QuoteCard title={textOf(children).trim()}>{blocks}</QuoteCard>;
  },
};

/** Allow inline `data:image/` URLs and local files (`file://`, `C:/…`) alongside standard web URLs, for images and file links. */
function markdownUrlTransform(url: string): string {
  if (/^data:image\/(?:png|jpe?g|gif|webp|bmp|ico|avif|svg\+xml);/i.test(url)) return url;
  if (isLocalFileHref(url)) return url;
  return defaultUrlTransform(url);
}

/** The reference links of a sent message survive; every other address is checked as react-markdown always does. */
function sentUrlTransform(url: string): string {
  return referenceFromHref(url) === null ? markdownUrlTransform(url) : url;
}

/**
 * Links leave the app through the platform seam for a URL, and become an editor tab for a path the agent wrote:
 * the desktop window refuses anything that is not http(s), so `src/foo.ts:42` would otherwise do nothing at all.
 */
function handleLinkClick(event: MouseEvent<HTMLElement>): void {
  const anchor = (event.target as HTMLElement | null)?.closest("a");
  const href = anchor?.getAttribute("href");
  if (!href) return;
  const target = linkTarget(href, selectedCwd());
  if (target.kind === "none") return;
  event.preventDefault();
  if (target.kind === "file") {
    openFile(target.path);
    return;
  }
  const item = githubItem(target.href);
  if (item) {
    const cwd = selectedCwd();
    if (cwd !== null) {
      useShellLayout.getState().openSplit({ kind: "github", cwd, repo: item.repo, item: { pull: item.pull, number: item.number } });
      return;
    }
  }
  void getPlatform()
    .then((platform) => platform.openExternal(target.href))
    .catch(() => undefined);
}

/** The folder relative links resolve against: the conversation on screen. Read at click time, not through a hook. */
function selectedCwd(): string | null {
  const threadId = useSelection.getState().threadId;
  return threadId === null ? null : (useAppStore.getState().threads[threadId]?.cwd ?? null);
}

export const ChatMarkdown = memo(function ChatMarkdown({
  text: source,
  inline = false,
  streaming = false,
  sentIn = null,
  className,
}: {
  text: string;
  inline?: boolean;
  streaming?: boolean;
  /** For the user's own message, the session it was sent in: its references and quotes are drawn as the composer drew them. */
  sentIn?: string | null;
  className?: string;
}) {
  const sent = sentIn !== null;
  const text = sent ? referenceLinks(source) : stripSuggestionsFences(source);
  if (inline) {
    return (
      <span onClick={handleLinkClick} className={cn("min-w-0 select-text [&>p]:inline", className)}>
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components} urlTransform={markdownUrlTransform}>
          {text}
        </ReactMarkdown>
      </span>
    );
  }
  // One renderer per top-level block, each skipped while its text holds: a streaming reply re-parses only the block
  // still growing. react-markdown renders a fragment, so the blocks' elements stay direct children of this element and
  // its `first:` and `last:` spacing still applies.
  const blocks = markdownBlocks(text);
  return (
    <SentIn.Provider value={sentIn}>
      <div
        onClick={handleLinkClick}
        className={cn("min-w-0 text-[15px] leading-[1.6] break-words text-foreground select-text", className)}
      >
        <Streaming.Provider value={streaming}>
          {blocks.map((block, index) => (
            <MarkdownBlock key={index} text={block} sent={sent} />
          ))}
        </Streaming.Provider>
      </div>
    </SentIn.Provider>
  );
});

const MarkdownBlock = memo(function MarkdownBlock({ text, sent }: { text: string; sent: boolean }) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      components={sent ? sentComponents : components}
      urlTransform={sent ? sentUrlTransform : markdownUrlTransform}
    >
      {text}
    </ReactMarkdown>
  );
});
