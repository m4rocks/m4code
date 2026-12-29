import { Code2, WrapText } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { toast } from "sonner";

import { getCachedHighlight, highlightCode } from "@/chat/markdown/highlight";
import { useThemeMode } from "@/hooks/useThemeMode";
import { cn } from "@/lib/utils";
import { api } from "@/runtime/api";
import { Button } from "@/ui/button";
import { LoadingRows } from "@/ui/loading-rows";

import { fileProblem, fileProblemMessage, languageForPath, type FileProblem } from "../editor.logic";
import type { EditorTab } from "../editorStore";

/** Markdown files open rendered, with their source one tap away. */
const MARKDOWN_PATH = /\.(?:md|markdown)$/i;

/** Above this many characters a phone reads plain monospace instead of waiting on the highlighter. */
const HIGHLIGHT_LIMIT = 200_000;

/** Above this many lines the plain view stops numbering them: a row each would flood a phone's DOM. */
const LINE_ROW_LIMIT = 5000;

const REMARK_PLUGINS = [remarkGfm];

type View =
  | { kind: "loading" }
  | { kind: "problem"; problem: FileProblem; size: number }
  | { kind: "ready"; text: string };

/** Line numbers for highlighted HTML: Shiki wraps every line in a `.line` span, so a counter can number them. */
const MOBILE_CODE_CSS = `
.mobile-code { counter-reset: mobile-line; }
.mobile-code pre { margin: 0; padding: 0 0.875rem; background: transparent !important; font: inherit; }
.mobile-code .line { display: block; position: relative; min-height: 1.55em; padding-left: 3rem; counter-increment: mobile-line; }
.mobile-code .line::before { content: counter(mobile-line); position: absolute; left: 0; width: 2.25rem; text-align: right; color: var(--subtle-foreground); user-select: none; }
.mobile-code.wrap .line { white-space: pre-wrap; overflow-wrap: anywhere; }
.mobile-code.nowrap .line { white-space: pre; }
`;

const MARKDOWN_COMPONENTS: Components = {
  h1: ({ children }) => <h1 className="mt-4 mb-2 text-lg font-semibold first:mt-0">{children}</h1>,
  h2: ({ children }) => <h2 className="mt-4 mb-2 text-base font-semibold first:mt-0">{children}</h2>,
  h3: ({ children }) => <h3 className="mt-3 mb-1.5 text-[15px] font-semibold first:mt-0">{children}</h3>,
  p: ({ children }) => <p className="my-2.5 leading-[1.6] first:mt-0 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="my-2.5 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children }) => <ol className="my-2.5 list-decimal space-y-1 pl-5">{children}</ol>,
  li: ({ children }) => <li className="leading-[1.6]">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2.5 border-l-[3px] border-muted-foreground pl-3 text-muted-foreground">{children}</blockquote>
  ),
  hr: () => <hr className="my-3 border-border" />,
  a: ({ children, href }) => (
    <a href={href} className="text-info underline underline-offset-2">
      {children}
    </a>
  ),
  code: ({ children, className }) => (
    <code className={cn("rounded-[4px] bg-secondary px-[5px] py-[1px] font-mono text-[0.92em]", className)}>{children}</code>
  ),
  pre: ({ children }) => (
    <pre className="my-2.5 overflow-x-auto rounded-lg bg-card p-3 font-mono text-[12.5px] leading-[1.55] [&_code]:rounded-none [&_code]:bg-transparent [&_code]:p-0">
      {children}
    </pre>
  ),
  table: ({ children }) => (
    <div className="my-2.5 overflow-x-auto">
      <table className="w-full border-collapse text-[0.92em]">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className="border-b border-border px-2 py-1 text-left font-medium">{children}</th>,
  td: ({ children }) => <td className="border-b border-border px-2 py-1 align-top">{children}</td>,
};

/**
 * A file on a phone: read-only, because Monaco never mounts on a narrow viewport. The text highlights in the same
 * worker the chat's code blocks use, plain monospace until it answers and instead of it for huge files; markdown
 * opens rendered. Line numbers, a wrap toggle, and a scroll to the line a link named come with it.
 */
export function MobileFileView({ tab }: { tab: Extract<EditorTab, { kind: "file" }> }) {
  const { path, hostId, line } = tab;
  const mode = useThemeMode();
  const markdown = MARKDOWN_PATH.test(path);
  const language = languageForPath(path);
  const [view, setView] = useState<View>({ kind: "loading" });
  const [raw, setRaw] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [highlighted, setHighlighted] = useState<{ text: string; look: string; html: string } | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .readFile(path, hostId)
      .then((file) => {
        if (cancelled) return;
        const problem = fileProblem(file);
        if (problem !== null) {
          setView({ kind: "problem", problem, size: file.size });
          return;
        }
        setView({ kind: "ready", text: file.text ?? "" });
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        toast.error("Cannot read the file", { description: String(error) });
        setView({ kind: "problem", problem: "unreadable", size: 0 });
      });
    return () => {
      cancelled = true;
    };
  }, [path, hostId]);

  const text = view.kind === "ready" ? view.text : null;
  // Rendered markdown is not code; its raw source is.
  const asCode = text !== null && (!markdown || raw);
  const look = `${mode}\u0000${language}`;
  const cached =
    asCode && text !== null && text.length <= HIGHLIGHT_LIMIT ? getCachedHighlight(text, language, mode) : null;

  useEffect(() => {
    if (text === null || !asCode || cached !== null || text.length > HIGHLIGHT_LIMIT) return;
    const superseded = new AbortController();
    highlightCode(text, language, mode, superseded.signal).then(
      (html) => setHighlighted({ text, look, html }),
      // It stays plain.
      () => undefined,
    );
    return () => superseded.abort();
  }, [text, asCode, cached, language, mode, look]);

  const html =
    cached ?? (highlighted !== null && highlighted.text === text && highlighted.look === look ? highlighted.html : null);

  // A link that named a line lands on it once there is text to scroll.
  useEffect(() => {
    if (line === undefined || text === null) return;
    const root = scroller.current;
    if (root === null) return;
    const target = root.querySelector(`[data-line="${line}"]`) ?? root.querySelectorAll(".line")[line - 1];
    target?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [line, text, html]);

  if (view.kind === "problem") {
    return (
      <div className="flex h-full items-center justify-center px-6 text-center text-xs text-subtle-foreground">
        {fileProblemMessage(view.problem, view.size)}
      </div>
    );
  }
  if (view.kind === "loading") {
    return <LoadingRows label="Reading file…" rows={8} />;
  }

  const lines = view.text.split("\n");
  const body = !asCode ? (
    <div ref={scroller} className="min-h-0 flex-1 overflow-auto px-4 py-3 text-[14px]">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={MARKDOWN_COMPONENTS}>
        {view.text}
      </ReactMarkdown>
    </div>
  ) : html !== null ? (
    <>
      <style>{MOBILE_CODE_CSS}</style>
      <div
        ref={scroller}
        className={cn(
          "mobile-code min-h-0 flex-1 overflow-auto py-2 font-mono text-[13px] leading-[1.55]",
          wrap ? "wrap" : "nowrap",
        )}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </>
  ) : (
    <div ref={scroller} className="min-h-0 flex-1 overflow-auto py-2 font-mono text-[13px] leading-[1.55]">
      {lines.length <= LINE_ROW_LIMIT ? (
        lines.map((chunk, at) => (
          <div key={at} data-line={at + 1} className="flex px-3.5">
            <span aria-hidden className="w-9 shrink-0 select-none pr-3 text-right text-subtle-foreground">
              {at + 1}
            </span>
            <span className={cn("min-w-0 flex-1", wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre")}>
              {chunk}
            </span>
          </div>
        ))
      ) : (
        // A row per line would flood the phone's DOM: one <pre>, no numbers.
        <pre className={cn("px-3.5", wrap ? "whitespace-pre-wrap wrap-anywhere" : "whitespace-pre")}>{view.text}</pre>
      )}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-panel-border bg-card-header px-2">
        <span className="min-w-0 flex-1 truncate pl-1 font-mono text-[12px] text-subtle-foreground">{language}</span>
        {markdown ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Raw markdown"
            aria-pressed={raw}
            title="Raw markdown"
            className="text-muted-foreground"
            onClick={() => setRaw((current) => !current)}
          >
            <Code2 aria-hidden />
          </Button>
        ) : null}
        {asCode ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Wrap long lines"
            aria-pressed={wrap}
            title="Wrap long lines"
            className="text-muted-foreground"
            onClick={() => setWrap((current) => !current)}
          >
            <WrapText aria-hidden />
          </Button>
        ) : null}
      </div>
      {body}
    </div>
  );
}
