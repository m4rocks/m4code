import { marked, type Token, type Tokens } from 'marked'
import DOMPurify from 'dompurify'
import { useMemo } from 'preact/hooks'
import { InlineUi } from './inline-ui'

function sanitize(html: string): string {
  return DOMPurify.sanitize(html, {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'video', 'audio', 'img'],
    FORBID_ATTR: ['style'],
    // Inline remote images could track the user or reach private hosts. Render no transcript images automatically.
  })
}
export function safeMarkdown(text: string): string {
  return sanitize(marked.parse(text, { async: false, breaks: false }))
}

function closedUiFence(token: Token): token is Tokens.Code {
  if (token.type !== 'code' || (token as Tokens.Code).lang?.split(/\s/)[0].toLowerCase() !== 'ui') return false
  const { raw, text } = token as Tokens.Code
  const marker = /^ {0,3}(`{3,}|~{3,})[^\n]*\n/.exec(raw)?.[1]
  if (!marker || text.length > 128 * 1024) return false
  const end = raw.trimEnd()
  const newline = end.lastIndexOf('\n')
  if (newline < 0) return false
  const last = end.slice(newline + 1).replace(/^ {0,3}/, '')
  return last.length >= marker.length && [...last].every(char => char === marker[0])
}

function agentBlocks(text: string) {
  const blocks: ({ html: string } | { ui: string })[] = []
  let prose: Token[] = []
  const flush = () => {
    if (prose.length) blocks.push({ html: sanitize(marked.parser(prose)) })
    prose = []
  }
  for (const token of marked.lexer(text)) {
    if (closedUiFence(token)) {
      flush()
      blocks.push({ ui: token.text })
    } else prose.push(token)
  }
  flush()
  return blocks
}

function MarkdownHtml({ html }: { html: string }) {
  return <div class="markdown" dangerouslySetInnerHTML={{ __html: html }} onClick={event => {
    const anchor = (event.target as Element).closest('a')
    if (!anchor) return
    const url = new URL(anchor.href, location.href)
    event.preventDefault()
    if (url.protocol === 'https:' || url.protocol === 'http:') window.open(url.href, '_blank', 'noopener,noreferrer')
  }} />
}

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => safeMarkdown(text), [text])
  return <MarkdownHtml html={html} />
}

export function AgentMarkdown({ text, send, disabled }: { text: string; send: (text: string) => Promise<boolean>; disabled: boolean }) {
  const blocks = useMemo(() => agentBlocks(text), [text])
  return <div class="agent-markdown">{blocks.map((block, i) => 'ui' in block
    ? <InlineUi key={i} source={block.ui} send={send} disabled={disabled} />
    : <MarkdownHtml key={i} html={block.html} />)}</div>
}
