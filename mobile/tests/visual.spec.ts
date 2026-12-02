// Renders every screen with long, awkward content at real phone widths. Screenshots land in /tmp/m4code-visual for a
// person to look at; the test fails when anything spills past the screen or is cut off without an ellipsis.
import { expect, test, type Page } from '@playwright/test'
import { fixture, session } from './fixture'
import type { Session, SessionSummary } from '../src/types'

const long = 'Refactor the remote companion pairing flow so Tailscale detection, Serve setup and device revocation all survive restarts'
const stress: Session = {
  ...session,
  title: long,
  branch: 'feature/remote-companion-tailscale-autodetect-and-pairing',
  cwd: '/home/someone/.local/share/m4code/worktrees/m4code-9f8fb297/an-extremely-long-worktree-folder-name',
  controls: {
    ...session.controls, working: true, waiting: false, idle: false, question: null, background_work: true,
    model: 'claude:opus-long', effort: 'xhigh', efforts: [['xhigh', 'Extra high']], permission: 'full-access',
    models: [{ id: 'claude:opus-long', name: 'Claude Opus 4.5 (1M context, extended thinking)', provider: 'Claude Code', refusal: null }, ...session.controls.models],
    queued: ['Then also run the whole headless suite and post the results', 'https://example.com/an/extremely/long/url/that/never/breaks/anywhere/at/all/because/it/has/no/spaces'],
    plan: [{ text: 'Done step', status: 'completed' }, { text: 'Verify every screen at 320 pixels wide without clipping or overflow anywhere', status: 'in_progress' }, { text: 'Later', status: 'pending' }],
    context: [187_000, 200_000],
  },
  page: { before: 12, total: 20, entries: [
    { index: 12, kind: 'user', text: `Please look at ${'https://github.com/m4rocks/m4code/pull/158/files#diff-aVeryLongAnchorWithoutAnyBreakingCharacters0123456789'} and fix it.`, title: null, status: null, has_more: false },
    { index: 13, kind: 'thought', text: 'Considering the layout constraints for narrow screens.', title: null, status: null, has_more: false },
    { index: 14, kind: 'tool', tool_kind: 'execute', text: 'cargo test --locked -- --ignored --test-threads=1 app::headless::remote::remote_message_targets_background_session_and_deduplicates\nerror[E0599]: no method named `close_session` found for mutable reference `&mut app::Workspace` in the current scope', title: 'Run cargo test --locked -- --ignored --test-threads=1 app::headless::remote::remote_message_targets_background_session', status: 'failed', has_more: true },
    { index: 15, kind: 'tool', tool_kind: 'edit', text: 'src/remote/server.rs', title: 'Edit src/remote/server.rs', status: 'running', has_more: false },
    { index: 16, kind: 'agent', text: `Here is \`a_very_long_inline_code_identifier_that_does_not_wrap_easily::with::paths\` and a table:\n\n| Column one | Column two | Column three | Column four |\n|---|---|---|---|\n| ${'value '.repeat(4)} | ${'value '.repeat(4)} | ${'value '.repeat(4)} | ${'value '.repeat(4)} |\n\n\`\`\`rust\nfn main() { println!("{}", "a line of code that is much wider than any phone screen could ever show at once"); }\n\`\`\`\n\nSupercalifragilisticexpialidociousSupercalifragilisticexpialidocious`, title: null, status: null, has_more: false },
    { index: 17, kind: 'notice', text: 'Moved to a new checkout. The next message continues this conversation in /home/someone/projects/another-very-long-folder-name.', title: null, status: null, has_more: false },
    { index: 18, kind: 'error', text: 'Could not save queued messages: EACCES /home/someone/.local/share/m4code/sessions/0123456789abcdef.json', title: null, status: null, has_more: false },
    { index: 19, kind: 'workspace', text: '/home/someone/.local/share/m4code/worktrees/m4code-9f8fb297/an-extremely-long-worktree-folder-name', title: null, status: null, has_more: false },
  ] },
  children: [{ id: 'child', title: 'Independent review of the remote companion pairing and Tailscale detection', project: 'm4code', provider: 'Codex', harness: 'codex', status: 'working', parent: 'session-b' }],
  links: [{ id: 'linked', title: 'Earlier session: design the remote companion protocol and its operation tracking' }],
  outline: [{ row: 12, preview: 'Please look at https://github.com/m4rocks/m4code/pull/158/files#diff-aVeryLongAnchor', turn: 7 }],
}
const question: Session = {
  ...stress, controls: { ...stress.controls, working: false, waiting: true, background_work: false, plan: [], queued: [],
    question: { id: 'q', title: 'Allow **Bash**: `rm -rf target/debug/incremental/m4code-1a2b3c4d5e6f7a8b9c0d/s-aVeryLongIncrementalCompilationFolder`?', multi_select: false, takes_text: true, options: [
      { id: 'once', name: 'Allow once', description: 'Run this command one time without changing the permission rules for this session', kind: 'allow_once' },
      { id: 'always', name: 'Always allow rm -rf target/debug/incremental for this project and every worktree', kind: 'allow_always' },
      { id: 'reject', name: 'Reject', kind: 'reject_once' },
    ] } },
}
const sessions: SessionSummary[] = [
  { id: stress.id, title: long, project: 'm4code-with-a-really-long-project-name', provider: 'Claude Code', harness: 'claude', status: 'working', parent: null },
  { id: 'b', title: 'Short', project: 'm4code', provider: 'Codex', harness: 'codex', status: 'waiting', parent: null },
  { id: 'c', title: 'Independent review of the remote companion pairing and Tailscale detection', project: null, provider: 'OpenCode', harness: 'opencode', status: 'failed', parent: stress.id },
  { id: 'd', title: 'Idle session', project: 'website', provider: 'Antigravity', harness: 'antigravity', status: 'idle', parent: null },
  { id: 'e', title: 'Reconnecting session', project: 'm4code', provider: 'Codex', harness: 'codex', status: 'reconnecting', parent: null },
]

/** Elements that stick out of the screen, and text cut off without an ellipsis. Scrolling boxes may hold wider content. */
async function problems(page: Page) {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth
    const out: string[] = []
    const name = (el: Element) => `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} "${(el.textContent || '').trim().slice(0, 40)}"`
    const scrolls = (el: Element | null): boolean => {
      for (let p = el?.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o === 'auto' || o === 'scroll') return true }
      return false
    }
    if (document.scrollingElement!.scrollWidth > width + 1) out.push(`page scrolls sideways: ${document.scrollingElement!.scrollWidth} > ${width}`)
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect(); const style = getComputedStyle(el) as CSSStyleDeclaration & { webkitLineClamp: string }
      if (!r.width || !r.height || style.visibility === 'hidden' || el.closest('.sr-only')) continue
      if ((r.right > width + 1 || r.left < -1) && !scrolls(el)) out.push(`outside the screen (${Math.round(r.left)}–${Math.round(r.right)} of ${width}): ${name(el)}`)
      const clipsX = ['hidden', 'clip'].includes(style.overflowX) && el.scrollWidth > el.clientWidth + 1
      if (clipsX && style.textOverflow !== 'ellipsis' && !el.closest('.logo')) out.push(`cut off without ellipsis (${el.scrollWidth} > ${el.clientWidth}): ${name(el)}`)
      if (style.textOverflow === 'ellipsis' && (el.textContent || '').trim() && r.width < 24) out.push(`squeezed to almost nothing (${Math.round(r.width)}px): ${name(el)}`)
      // Content hidden by a clipping parent, such as a squeezed chip whose label spills out of it.
      if (el.closest('.logo, svg') && el.tagName.toLowerCase() !== 'svg') continue
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const ps = getComputedStyle(p) as CSSStyleDeclaration & { webkitLineClamp: string }
        if (['auto', 'scroll'].includes(ps.overflowX) || ['auto', 'scroll'].includes(ps.overflowY)) break
        if (!['hidden', 'clip'].includes(ps.overflowX)) continue
        if (ps.textOverflow === 'ellipsis' || ps.webkitLineClamp !== 'none') break
        const b = p.getBoundingClientRect()
        if (r.right > b.right + 1 || r.left < b.left - 1) out.push(`clipped by its parent ${name(p)}: ${name(el)}`)
        break
      }
    }
    return [...new Set(out)]
  })
}

for (const [w, h] of [[320, 568], [375, 667], [390, 844], [430, 932]]) {
  test(`every screen fits at ${w}px`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' })
    const page = await context.newPage()
    const found: string[] = []
    const check = async (shot: string) => {
      await page.waitForTimeout(150)
      await page.screenshot({ path: `/tmp/m4code-visual/${shot}-${w}.png` })
      found.push(...(await problems(page)).map(p => `${shot}: ${p}`))
    }
    await fixture(page, true, stress, sessions)
    await page.goto('/')
    await expect(page.getByText('Short', { exact: true })).toBeVisible()
    await check('sessions')
    await page.goto(`/#/session/${stress.id}`)
    await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: /tool calls/ }).first().click()
    await page.getByRole('button', { name: /^Run cargo test/ }).click()
    await page.getByLabel('Message', { exact: true }).fill('A draft that is long enough to wrap onto a few lines in the composer on a narrow phone screen, to see how it grows.')
    await page.locator('.conversation').evaluate(el => { el.scrollTop = 0 })
    await check('chat-top')
    await page.locator('.conversation').evaluate(el => { el.scrollTop = el.scrollHeight })
    await check('chat-bottom')
    await page.getByRole('button', { name: '2 queued' }).click()
    await check('chat-queue')
    await page.getByRole('button', { name: 'Session controls' }).click()
    await check('controls-top')
    await page.locator('.sheet').evaluate(el => { el.scrollTop = el.scrollHeight })
    await check('controls-bottom')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: 'Device settings' }).click()
    await check('device')
    await page.keyboard.press('Escape')
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await fixture(page, true, question, sessions)
    await page.reload()
    await expect(page.getByText('Allow once')).toBeVisible()
    await page.locator('.conversation').evaluate(el => { el.scrollTop = el.scrollHeight })
    await check('question')
    await page.unrouteAll({ behavior: 'ignoreErrors' })
    await fixture(page, false)
    await page.goto('/')
    await check('pair')
    await context.close()
    expect(found).toEqual([])
  })
}
