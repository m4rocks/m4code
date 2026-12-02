import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import type { Mutation, Session, SessionSummary } from '../src/types'

export const session: Session = {
  epoch: 'test-epoch', id: 'session-b', title: 'Review the mobile companion', cwd: '/projects/m4code/tidy-heron', branch: 'tidy-heron',
  controls: {
    generation: 'generation', revision: 'revision', working: false, waiting: true, loading: false, error: null, idle: false, turn: 1, background_work: false,
    question: { id: 'question-1', title: 'Which approach should we use?', multi_select: false, takes_text: true, options: [{ id: 'preact', name: 'Preact SPA', description: 'Keep session execution on your computer.', kind: 'allow_once' }] },
    permission: 'auto', permissions: ['read-only', 'auto', 'full-access'], permission_pending: false, options_pending: false,
    model: 'codex:sol', models: [{ id: 'codex:sol', name: 'Sol', provider: 'Codex', refusal: null }, { id: 'claude:opus', name: 'Opus', provider: 'Claude Code', refusal: null }], effort: 'medium', efforts: [['medium', 'Medium']],
    context: [32000, 200000], cache: '85% cache hits', compaction: 'On', compact_supported: true, queue_held: false, queued: [], continue_refusal: null, plan: [],
  },
  page: { before: 0, total: 4, entries: [
    { index: 0, kind: 'user', text: 'Build a mobile companion for my open sessions.', title: null, status: null, has_more: false },
    { index: 1, kind: 'tool', tool_kind: 'read', text: 'src/remote/server.rs\nsrc/thread/remote.rs', title: 'Read session controls', status: 'done', has_more: false },
    { index: 2, kind: 'agent', text: 'The **Preact SPA** connects privately through Tailscale.\n\n- Your sessions stay on this computer.\n- Approvals appear here when an agent needs you.\n\n```rust\nlet session = workspace.session(id);\n```', title: null, status: null, has_more: false },
    { index: 3, kind: 'agent', text: '<img src=x onerror="window.pwned=1"><script>window.pwned=1</script>[unsafe](javascript:alert(1))', title: null, status: null, has_more: false },
  ] }, auto_compact: null, auto_compact_effective: true, precompute_compact: null, git_available: true, git_busy: false,
  links: [], children: [], outline: [{ row: 0, preview: 'Build a mobile companion', turn: 1 }],
}
export async function fixture(page: Page, paired = true, current: Session = session, list: SessionSummary[] = [{ id: session.id, title: session.title, project: 'm4code', provider: 'Codex', harness: 'codex', status: 'waiting', parent: null }]) {
  const commands: Mutation[] = []
  // Playwright cannot hold a routed response open, so keep each fixture stream open like the host's.
  await page.addInitScript(() => {
    class OpenEventSource extends EventTarget {
      onerror: ((event: Event) => void) | null = null
      readyState = 1
      constructor(public url: string) {
        super()
        void fetch(url).then(r => r.text()).then(body => {
          for (const block of body.split('\n\n')) {
            const type = /^event: (.*)$/m.exec(block)?.[1]; const data = /^data: (.*)$/m.exec(block)?.[1]
            if (type && data) this.dispatchEvent(new MessageEvent(type, { data }))
          }
        })
      }
      close() { this.readyState = 2 }
    }
    (window as unknown as { EventSource: unknown }).EventSource = OpenEventSource
  })
  await page.route('**/theme.css', route => route.fulfill({ contentType: 'text/css', body: ':root{--window:#181818;--background:#121212;--inset:#101010;--card:#1a1a1a;--card-header:#161616;--popover:#1a1a1a;--foreground:#f0f0f0;--muted-foreground:#8e8e8e;--subtle-foreground:#5e5e5e;--primary:#ffffff;--primary-foreground:#121212;--primary-hover:#dcdcdc;--secondary:#1b1b1b;--secondary-hover:#262626;--muted:#1f1f21;--accent:#222222;--row-hover:#1c1c1c;--row-active:#242424;--input:#2c2c2c;--track:#252834;--border:#242424;--panel-border:#282828;--ring:#444444;--destructive:#e06c75;--destructive-subtle:#251417;--destructive-subtle-border:#55242a;--destructive-solid:#5a2327;--destructive-solid-foreground:#ffd9dc;--success:#7fb069;--warning:#e5c07b;--notice:#1d1512;--notice-border:#3a2a24;--busy:#e5c07b;--claude:#d97757;--panel-radius:8px;--panel-gap:6px}' }))
  // The desktop's own logo SVGs, read from the Rust source the server serves them from.
  const source = readFileSync(new URL('../../src/panels/logos.rs', import.meta.url), 'utf8')
  const logos: Record<string, string> = Object.fromEntries([...source.matchAll(/logo!\(\w+, "(\w+)", r#"(.*?)"#\);/g)].map(([, name, body]) => [name, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${body}</svg>`]))
  logos.m4code = /path: "logos\/m4code.svg",\s*svg: r#"(.*?)"#/s.exec(source)![1]
  await page.route('**/logos/*.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: logos[new URL(route.request().url()).pathname.split('/').pop()!.replace('.svg', '')] || '<svg xmlns="http://www.w3.org/2000/svg"/>' }))
  await page.route('**/api/v1/**', async route => {
    const request = route.request(); const url = new URL(request.url())
    let value: unknown = {}
    if (url.pathname.endsWith('/info')) value = { version: 1, epoch: 'test-epoch', paired, push_key: null }
    else if (url.pathname.endsWith('/pair')) { paired = true; value = { paired: true } }
    else if (url.pathname.endsWith('/commands')) { const command = request.postDataJSON() as Mutation; commands.push(command); value = { id: command.id, state: 'completed', message: 'Applied' } }
    else if (url.pathname.endsWith('/worktrees')) value = { worktrees: [{ target: current.cwd, name: current.branch, branch: current.branch, current: true }] }
    else if (url.pathname.endsWith('/events')) {
      value = url.searchParams.has('session_id') ? current : { epoch: 'test-epoch', sessions: list }
      await route.fulfill({ contentType: 'text/event-stream', body: `event: snapshot\ndata: ${JSON.stringify(value)}\n\n` }); return
    } else if (url.pathname.endsWith('/sessions')) value = { epoch: 'test-epoch', sessions: list }
    else value = current
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) })
  })
  return commands
}
