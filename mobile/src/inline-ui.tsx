import DOMPurify from 'dompurify'
import { h, type ComponentChildren } from 'preact'
import { useMemo, useState } from 'preact/hooks'

const htmlTags = 'a b blockquote br code dd del div dl dt em h1 h2 h3 h4 h5 h6 hr i kbd li ol p pre small span strong sub sup table tbody td th thead tfoot tr ul'.split(' ')
const widgets = 'badge button callout card chart check checkbox m4-col details grid progress row series summary tab tabs'.split(' ')
const svgTags = 'svg g defs marker path rect circle ellipse line polyline polygon text tspan title desc linearGradient radialGradient stop clipPath'.split(' ')
const svgAttrs = 'viewBox preserveAspectRatio width height x y x1 y1 x2 y2 cx cy r rx ry d points fill fill-opacity stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-opacity opacity transform text-anchor dominant-baseline font-size font-weight id marker-end marker-start marker-mid markerWidth markerHeight markerUnits refX refY orient offset stop-color stop-opacity gradientUnits gradientTransform clip-path'.split(' ')
const allowedAttrs = 'label name checked send submit open cols value max title type labels values color style colspan rowspan href'.split(' ')
const svgNamespace = 'http://www.w3.org/2000/svg'
const theme = {
  text: 'foreground', dim: 'muted-foreground', faint: 'subtle-foreground', accent: 'primary',
  ok: 'success', warn: 'warning', danger: 'destructive', info: 'info',
  bg: 'background', surface: 'card', raised: 'muted', border: 'panel-border',
}
const styleProperties = 'align-items background-color border-color color display flex-direction flex-wrap font-style font-weight gap grid-column grid-template-columns justify-content text-align text-decoration'.split(' ')

function parse(source: string) {
  // The dialect uses <col> for layout and allows self-closing widgets. HTML treats <col> as a table element.
  const expanded = source.replace(/<(\/?)([a-z][\w-]*)(?:"[^"]*"|'[^']*'|[^"'>])*>/gi, (tag, closing: string, originalName: string) => {
    const name = originalName.toLowerCase() === 'col' ? 'm4-col' : originalName.toLowerCase()
    const suffix = tag.slice(1 + closing.length + originalName.length)
    if (!closing && widgets.includes(name) && suffix.endsWith('/>')) return `<${name}${suffix.slice(0, -2)}></${name}>`
    return `<${closing}${name}${suffix}`
  })
  return DOMPurify.sanitize(expanded, {
    ALLOWED_TAGS: [...htmlTags, ...widgets, ...svgTags],
    ALLOWED_ATTR: [...allowedAttrs, ...svgAttrs], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false,
    ADD_URI_SAFE_ATTR: ['send', 'submit', 'open', 'label', 'values', 'labels'],
    RETURN_DOM_FRAGMENT: true,
  })
}

function safeStyle(node: Element) {
  const declarations = (node as HTMLElement).style
  const result: Record<string, string> = {}
  for (const property of styleProperties) {
    const value = declarations?.getPropertyValue(property).trim()
    if (value && !/[^\w\s%.,#()+/-]|\burl\s*\(/i.test(value)) result[property] = value
  }
  return result
}

function diagram(node: Element) {
  const copy = node.cloneNode(true) as Element
  const colors = getComputedStyle(document.documentElement)
  for (const element of [copy, ...copy.querySelectorAll('*')]) {
    if (element.namespaceURI !== svgNamespace || !svgTags.includes(element.localName)) {
      element.remove()
      continue
    }
    for (const { name, value } of [...element.attributes]) {
      if (!svgAttrs.includes(name) || (/url\s*\(/i.test(value) && !/^url\(#[\w-]+\)$/.test(value))) {
        element.removeAttribute(name)
        continue
      }
      element.setAttribute(name, value.replace(/var\(--([a-z]+)\)/g, (original, key: keyof typeof theme) =>
        Object.hasOwn(theme, key) ? colors.getPropertyValue(`--${theme[key]}`).trim() || 'currentColor' : original))
    }
  }
  copy.setAttribute('color', colors.getPropertyValue('--foreground').trim())
  copy.setAttribute('font-family', 'system-ui, sans-serif')
  return `data:image/svg+xml,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`
}

function Diagram({ node }: { node: Element }) {
  const src = useMemo(() => diagram(node), [node])
  return <img src={src} alt={node.querySelector('title')?.textContent || 'Inline diagram'} />
}

function Chart({ node }: { node: Element }) {
  const labels = (node.getAttribute('labels') || '').split(',').map(label => label.trim())
  const series = [node, ...node.querySelectorAll(':scope > series')].slice(0, 8).flatMap(source => {
    const raw = source.getAttribute('values')?.trim().replace(/,$/, '').split(',').slice(0, 60)
    if (!raw?.length || raw.some(v => !v.trim() || !Number.isFinite(Number(v)))) return []
    return [{ name: source.getAttribute('name'), values: raw.map(Number) }]
  })
  if (!series.length) return null
  const colors = ['var(--accent)', 'var(--info)', 'var(--ok)', 'var(--warn)']
  const values = series.flatMap(s => s.values)
  const scale = Math.max(1, ...values.map(Math.abs))
  const low = Math.min(0, ...values.map(x => x / scale))
  const high = Math.max(0, ...values.map(x => x / scale)) || (low === 0 ? 1 : 0)
  const ratio = (value: number) => (value / scale - low) / (high - low)
  const count = Math.max(...series.map(s => s.values.length))
  const label = (index: number) => labels[index] || String(index + 1)
  return <figure class="ui-chart">
    {series.some(s => s.name) && <figcaption>{series.map((s, i) => <span key={i} style={{ color: colors[i % colors.length] }}>{s.name || `Series ${i + 1}`}</span>)}</figcaption>}
    {node.getAttribute('type') === 'line' ? <>
      <svg viewBox="0 0 300 110" role="img" aria-label="Line chart">
        <line x1="5" x2="295" y1={105 - ratio(0) * 100} y2={105 - ratio(0) * 100} stroke="var(--border)" />
        {series.map((s, i) => <g key={i} stroke={colors[i % colors.length]}>
          <polyline points={s.values.map((v, j) => `${5 + 290 * j / Math.max(1, count - 1)},${105 - 100 * ratio(v)}`).join(' ')} fill="none" stroke-width="2" />
          {s.values.map((v, j) => <circle key={j} cx={5 + 290 * j / Math.max(1, count - 1)} cy={105 - 100 * ratio(v)} r="2"><title>{label(j)}: {v}</title></circle>)}
        </g>)}
      </svg><div class="ui-chart-labels"><span>{label(0)}</span>{count > 1 && <span>{label(count - 1)}</span>}</div>
    </> : Array.from({ length: count }, (_, j) => <div class="ui-bar-group" key={j}><span>{label(j)}</span><div>
      {series.map((s, i) => s.values[j] === undefined ? null : <div class="ui-bar-row" key={i}><div class="ui-bar-track"><span style={{
        left: `${Math.min(ratio(0), ratio(s.values[j])) * 100}%`,
        width: `${Math.abs(ratio(s.values[j]) - ratio(0)) * 100}%`,
        backgroundColor: colors[i % colors.length],
      }} /></div><small>{s.values[j]}</small></div>)}
    </div></div>)}
  </figure>
}

type Send = (text: string) => Promise<boolean>
const checkSelector = 'check, checkbox'
const checkLabel = (el: Element) => (el.getAttribute('label') || el.getAttribute('name'))?.trim() || 'Option'

export function InlineUi({ source, send, disabled }: { source: string; send: Send; disabled: boolean }) {
  const fragment = useMemo(() => parse(source), [source])
  const [checked, setChecked] = useState<Map<Element, boolean>>(() => new Map())
  const [tabs, setTabs] = useState<Map<Element, number>>(() => new Map())
  const [sent, setSent] = useState<Set<Element>>(() => new Set())
  const [sending, setSending] = useState(false)
  const isChecked = (el: Element) => checked.get(el) ?? el.hasAttribute('checked')

  function children(parent: ParentNode, path: string, depth: number) {
    return Array.from(parent.childNodes, (node, i) => renderNode(node, `${path}.${i}`, depth + 1))
  }

  function renderNode(node: Node, key: string, depth: number): ComponentChildren {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent
    if (!(node instanceof Element) || depth > 64) return null
    const tag = node.localName
    const attr = (name: string) => node.getAttribute(name)?.trim()
    const style = safeStyle(node)
    const body = () => children(node, key, depth)
    if (node.namespaceURI === svgNamespace) return tag === 'svg' ? <Diagram key={key} node={node} /> : null
    if (tag === 'button') {
      const prefix = attr('submit')
      const selected = prefix ? [...fragment.querySelectorAll(checkSelector)].filter(isChecked).map(checkLabel) : []
      const prompt = prefix ? `${prefix} ${selected.join(', ') || '(none)'}` : attr('send')
      const target = attr('open')
      return <div key={key} class="ui-action">
        <button type="button" style={style} disabled={disabled || sending || sent.has(node) || !!target || !prompt} onClick={async () => {
          if (!prompt || target || sending || sent.has(node)) return
          setSending(true)
          try { if (await send(prompt)) setSent(previous => new Set(previous).add(node)) }
          finally { setSending(false) }
        }}>{body()}</button>
        {(target || prompt) && <small>{target ? `Available on desktop: ${target}` : prompt}</small>}
      </div>
    }
    if (tag === 'check' || tag === 'checkbox') return <label key={key} class="ui-check" style={style}>
      <input type="checkbox" checked={isChecked(node)} onChange={event => {
        const value = event.currentTarget.checked
        setChecked(previous => new Map(previous).set(node, value))
      }} />{checkLabel(node)}
    </label>
    if (tag === 'tabs') {
      const pages = Array.from(node.children).filter(el => el.localName === 'tab')
      const active = tabs.get(node) ?? 0
      return <div key={key} class="ui-tabs" style={style}>
        <div class="ui-tab-buttons">{pages.map((page, i) => <button key={i} type="button" aria-pressed={i === active} onClick={() => setTabs(previous => new Map(previous).set(node, i))}>{page.getAttribute('title') || `Tab ${i + 1}`}</button>)}</div>
        {pages[active] && <div key={active}>{children(pages[active], key, depth)}</div>}
      </div>
    }
    if (tag === 'chart') return <Chart key={key} node={node} />
    if (tag === 'progress') return <progress key={key} value={Number(attr('value')) || 0} max={Number(attr('max')) || 100} aria-label={attr('label') || 'Progress'} />
    if (tag === 'series') return null
    if (tag === 'details') return <details key={key} open={node.hasAttribute('open')} style={style}>{body()}</details>
    if (tag === 'a') {
      const url = attr('href')
      return url && /^https?:\/\//i.test(url)
        ? <a key={key} href={url} target="_blank" rel="noopener noreferrer">{body()}</a>
        : <span key={key}>{body()}</span>
    }
    if (tag === 'grid') {
      const cols = Math.max(1, Math.min(3, Math.trunc(Number(attr('cols'))) || 2))
      return <div key={key} class="ui-grid" style={{ ...style, '--ui-cols': cols }}>{body()}</div>
    }
    const props = { key, style, colSpan: attr('colspan'), rowSpan: attr('rowspan') }
    if (tag === 'summary' || htmlTags.includes(tag)) return h(tag, props, tag === 'br' || tag === 'hr' ? undefined : body())
    return <div key={key} class={tag === 'm4-col' ? 'ui-col' : `ui-${tag}`} style={style}>{body()}</div>
  }

  return <div class="inline-ui">{children(fragment, '', 0)}</div>
}
