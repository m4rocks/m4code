import { Check, Copy } from "lucide-react";
import { useEffect, useState, type MouseEvent, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

import { cn } from "@/lib/utils";
import { Button } from "@/ui/button";

import { getPlatform } from "@/platform";
import { useSelection } from "@/runtime/selection";
import { useAppStore } from "@/runtime/store";

import { copyText, openFile } from "./actions";
import { highlightCode } from "./highlight";
import { linkTarget } from "./link.logic";
import { useThemeMode } from "./useThemeMode";

/** Markdown for messages and thoughts: GFM, Shiki code blocks and a copy button on each block. */

function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && "props" in node) {
    return textOf((node.props as { children?: ReactNode }).children);
  }
  return "";
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const theme = useThemeMode();
  const [html, setHtml] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let live = true;
    void highlightCode(code, language, theme)
      .then((next) => {
        if (live) setHtml(next);
      })
      .catch(() => {
        if (live) setHtml(null);
      });
    return () => {
      live = false;
    };
  }, [code, language, theme]);

  return (
    <div className="group/code my-2 overflow-hidden rounded-lg border border-border/70 bg-secondary">
      <div className="flex items-center justify-between gap-2 border-b border-border/50 pr-1 pl-3">
        <span className="truncate font-mono text-xs text-muted-foreground">{language}</span>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={copied ? "Copied" : "Copy code"}
          title={copied ? "Copied" : "Copy code"}
          onClick={() => {
            copyText(code);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          }}
          className="text-muted-foreground opacity-0 transition-opacity group-hover/code:opacity-100 focus-visible:opacity-100"
        >
          {copied ? <Check /> : <Copy />}
        </Button>
      </div>
      {html ? (
        <div
          className="overflow-x-auto text-xs leading-relaxed [&_code]:bg-transparent! [&_pre]:m-0 [&_pre]:bg-transparent! [&_pre]:px-3 [&_pre]:py-2"
          dangerouslySetInnerHTML={{ __html: html }}
        />
      ) : (
        <pre className="overflow-x-auto px-3 py-2 font-mono text-xs leading-relaxed">{code}</pre>
      )}
    </div>
  );
}

function CodeFence({ children }: { children?: ReactNode }) {
  const child = Array.isArray(children) ? children[0] : children;
  if (typeof child === "object" && child !== null && "props" in child) {
    const props = child.props as { className?: string; children?: ReactNode };
    const language = /language-([\w+#.-]+)/.exec(props.className ?? "")?.[1] ?? "text";
    return <CodeBlock language={language} code={textOf(props.children).replace(/\n$/, "")} />;
  }
  return (
    <pre className="my-2 overflow-x-auto rounded-lg border border-border/70 bg-secondary px-3 py-2 font-mono text-xs">
      {children}
    </pre>
  );
}

const components: Components = {
  pre: ({ node, children }) => {
    void node;
    return <CodeFence>{children}</CodeFence>;
  },
  code: ({ node, children, ...props }) => {
    void node;
    return (
      <code
        {...props}
        className="rounded border border-border/50 bg-muted px-1 py-px font-mono text-xs text-foreground"
      >
        {children}
      </code>
    );
  },
  p: ({ node, ...props }) => {
    void node;
    return <p className="my-1.5 leading-relaxed first:mt-0 last:mb-0" {...props} />;
  },
  a: ({ node, href, children, ...props }) => {
    void node;
    // A link with nowhere to go — another scheme, or a path with no conversation to resolve it against — reads as
    // plain text instead of a link that swallows the click.
    if (linkTarget(href ?? "", selectedCwd()).kind === "none") {
      return <span className="text-foreground">{children}</span>;
    }
    return (
      <a
        {...props}
        href={href}
        className="text-info underline underline-offset-2 hover:text-info-hover"
      >
        {children}
      </a>
    );
  },
  ul: ({ node, ...props }) => {
    void node;
    return <ul className="my-1.5 list-disc space-y-0.5 pl-5" {...props} />;
  },
  ol: ({ node, ...props }) => {
    void node;
    return <ol className="my-1.5 list-decimal space-y-0.5 pl-5" {...props} />;
  },
  li: ({ node, ...props }) => {
    void node;
    return <li className="leading-relaxed" {...props} />;
  },
  h1: ({ node, ...props }) => {
    void node;
    return <h1 className="mt-3 mb-1.5 text-base font-semibold" {...props} />;
  },
  h2: ({ node, ...props }) => {
    void node;
    return <h2 className="mt-3 mb-1.5 text-sm font-semibold" {...props} />;
  },
  h3: ({ node, ...props }) => {
    void node;
    return <h3 className="mt-2.5 mb-1 text-sm font-semibold" {...props} />;
  },
  blockquote: ({ node, ...props }) => {
    void node;
    return (
      <blockquote
        {...props}
        className="my-2 border-l-2 border-border pl-3 text-muted-foreground"
      />
    );
  },
  hr: ({ node, ...props }) => {
    void node;
    return <hr {...props} className="my-3 border-border" />;
  },
  table: ({ node, ...props }) => {
    void node;
    return (
      <div className="my-2 overflow-x-auto">
        <table {...props} className="w-full border-collapse text-xs" />
      </div>
    );
  },
  th: ({ node, ...props }) => {
    void node;
    return (
      <th
        {...props}
        className="border border-border bg-muted px-2 py-1 text-left font-medium text-foreground"
      />
    );
  },
  td: ({ node, ...props }) => {
    void node;
    return <td {...props} className="border border-border px-2 py-1 align-top" />;
  },
  img: ({ node, ...props }) => {
    void node;
    return <img {...props} alt={props.alt ?? ""} className="my-2 max-w-full rounded-md" />;
  },
};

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
  void getPlatform()
    .then((platform) => platform.openExternal(target.href))
    .catch(() => undefined);
}

/** The folder relative links resolve against: the conversation on screen. Read at click time, not through a hook. */
function selectedCwd(): string | null {
  const threadId = useSelection.getState().threadId;
  return threadId === null ? null : (useAppStore.getState().threads[threadId]?.cwd ?? null);
}

export function ChatMarkdown({
  text,
  inline = false,
  className,
}: {
  text: string;
  inline?: boolean;
  className?: string;
}) {
  if (inline) {
    return (
      <span
        onClick={handleLinkClick}
        className={cn("min-w-0 [&>p]:inline", className)}
      >
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {text}
        </ReactMarkdown>
      </span>
    );
  }
  return (
    <div onClick={handleLinkClick} className={cn("min-w-0 text-sm break-words text-foreground", className)}>
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
