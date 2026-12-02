import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { useMemo } from 'preact/hooks'
export function safeMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false, breaks: false }), {
    FORBID_TAGS: ['style', 'form', 'input', 'button', 'iframe', 'object', 'video', 'audio', 'img'],
    FORBID_ATTR: ['style'],
    // Inline remote images could track the user or reach private hosts. Render no transcript images automatically.
  })
}
export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => safeMarkdown(text), [text])
  return <div class="markdown" dangerouslySetInnerHTML={{ __html: html }} onClick={event => {
    const anchor = (event.target as Element).closest('a')
    if (!anchor) return
    const url = new URL(anchor.href, location.href)
    event.preventDefault()
    if (url.protocol === 'https:' || url.protocol === 'http:') window.open(url.href, '_blank', 'noopener,noreferrer')
  }} />
}
