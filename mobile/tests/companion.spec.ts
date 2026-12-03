import { expect, test } from '@playwright/test'
import { fixture, host, session } from './fixture'

test('mobile session, approvals, independent draft and explicit command targets', async ({ page }) => {
  const commands = await fixture(page)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible()
  await page.screenshot({ path: '/tmp/m4code-mobile-sessions.png', fullPage: true })
  await page.getByText(session.title, { exact: true }).click()
  await expect(page.getByText('Which approach should we use?')).toBeVisible()
  await expect(page.locator('.markdown img, .markdown script')).toHaveCount(0)
  await page.getByLabel('Preact SPA').check()
  await page.getByRole('button', { name: 'Submit answer' }).click()
  await expect.poll(() => commands.length).toBe(1)
  expect(commands[0].session_id).toBe('session-b')
  expect(commands[0].command).toEqual({ kind: 'answer', question_id: 'question-1', options: ['preact'], text: null, decline: false })
  await expect(page.getByRole('button', { name: 'Submit answer' })).toBeEnabled()
  await expect(page.locator('.composer-area [role="status"]')).toHaveCount(0)
  await page.getByLabel('Message', { exact: true }).fill('Keep this draft')
  await page.reload()
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Keep this draft')
  await page.screenshot({ path: '/tmp/m4code-mobile-chat.png', fullPage: true })
  await page.getByRole('button', { name: 'Session controls' }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Permissions' })).toBeDisabled()
  await page.getByRole('combobox', { name: 'Model' }).selectOption('claude:opus')
  await expect(page.getByText('Hand this conversation to Opus · Claude Code?')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Model' })).toHaveValue('codex:sol')
  await page.getByRole('button', { name: 'Cancel' }).click()
  expect(commands.filter(c => c.command.kind === 'model')).toHaveLength(0)
  await page.screenshot({ path: '/tmp/m4code-mobile-controls.png', fullPage: true })
})

test('agent inline UI renders and sends explicit card actions to the open session', async ({ page }) => {
  const withCard = structuredClone(session)
  withCard.controls.inline_visuals = true
  withCard.page.entries[2].text = [
    'Pick a check.',
    '```ui',
    '<card><tabs><tab title="Choices"><col><check label="Lint"/><check label="Tests" checked/>' +
      '<button submit="Run" onclick="window.pwned=1">Run checks</button></col></tab>' +
      '<tab title="Preview"><details><summary>More</summary><progress value="75"/></details>' +
      '<chart type="bar" labels="Passed,Failed"><series name="Checks" values="3,1"/></chart>' +
      '<svg viewBox="0 0 30 20"><rect width="20" height="10"/></svg></tab></tabs>' +
      '<button send="Keep going">Continue work</button><button open="README.md">Open file</button>' +
      '<img src="/never-load"><script>window.pwned=1</script></card>',
    '```',
    '~~~ui',
    '<button send="too early">Unfinished card</button>',
  ].join('\n')
  withCard.page.entries[0].text = '```ui\n<button send="from user">User example</button>\n```'
  const commands = await fixture(page, true, withCard)
  const requests: string[] = []
  page.on('request', request => requests.push(new URL(request.url()).pathname))
  await page.goto(`/#/session/${session.id}`)
  await page.getByRole('textbox', { name: 'Message', exact: true }).fill('Leave this draft alone')
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  await page.getByText('More', { exact: true }).click()
  await expect(page.getByRole('progressbar')).toHaveAttribute('value', '75')
  const diagram = page.getByRole('img', { name: 'Inline diagram' })
  await expect(diagram).toBeVisible()
  await expect.poll(() => diagram.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(page.getByText('Passed', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Choices', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Lint', exact: true }).check()
  await page.locator('.inline-ui').screenshot({ path: '/tmp/m4code-mobile-inline-ui.png' })
  await page.getByRole('button', { name: 'Run checks', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Run checks', exact: true })).toBeDisabled()
  await page.getByRole('button', { name: 'Continue work', exact: true }).click()
  await expect.poll(() => commands.length).toBe(2)
  expect(commands.map(({ session_id, command }) => [session_id, command])).toEqual([
    [session.id, { kind: 'send', text: 'Run Lint, Tests', follow_up: 'queue' }],
    [session.id, { kind: 'send', text: 'Keep going', follow_up: 'queue' }],
  ])
  await expect(page.getByRole('textbox', { name: 'Message', exact: true })).toHaveValue('Leave this draft alone')
  await expect(page.getByRole('button', { name: 'Open file', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Unfinished card', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'User example', exact: true })).toHaveCount(0)
  expect(await page.evaluate(() => Reflect.get(window, 'pwned'))).toBeUndefined()
  expect(requests).not.toContain('/never-load')
})
test('QR pairing completes automatically without PIN input or localStorage credentials', async ({ page }) => {
  await fixture(page, false)
  const pairedPayloads: Array<{ code?: string; name?: string }> = []
  await page.route('**/api/v1/pair', async route => {
    pairedPayloads.push(route.request().postDataJSON())
    await route.fallback()
  })
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Pair this phone' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Scan QR code' })).toBeVisible()
  await expect(page.getByLabel('Pairing code')).toHaveCount(0)
  await page.screenshot({ path: '/tmp/m4code-mobile-pair.png' })
  const token = '0123456789abcdef0123456789abcdef'
  await page.goto(`about:blank`)
  await page.goto(`/#pair=${token}`)
  await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible()
  expect(pairedPayloads).toEqual([expect.objectContaining({ code: token })])
  expect(page.url()).not.toContain('pair=')
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([])
})

test('live heartbeats preserve the session list and open chat', async ({ page }) => {
  await fixture(page)
  // Only the stream can populate the cache, so an HTTP snapshot can't hide a bad update.
  await page.route(/\/api\/v1\/sessions(?:\/[^/?]+)?$/, route => route.abort())
  await page.route(/\/api\/v1\/events(?:\?|$)/, async route => {
    const snapshot = new URL(route.request().url()).searchParams.has('session_id')
      ? session
      : { epoch: session.epoch, sessions: [{ id: session.id, title: session.title, status: 'waiting' }] }
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\nevent: heartbeat\ndata: {}\n\n`,
    })
  })
  await page.goto('/')
  await expect(page.getByText('1 open', { exact: true })).toBeVisible()
  await page.getByText(session.title, { exact: true }).click()
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
})

test('an unreachable computer shows the offline screen, and Try again reconnects', async ({ page }) => {
  await fixture(page)
  host.down = true
  await page.goto('/')
  await expect(page.getByRole('heading', { name: "Can't reach your computer" })).toBeVisible()
  await page.screenshot({ path: '/tmp/m4code-mobile-offline.png' })
  host.down = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible()
})
test('a session that stops answering falls back to the offline screen and recovers', async ({ page }) => {
  await fixture(page)
  await page.goto(`/#/session/${session.id}`)
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  await expect(page.locator('.connection')).toHaveCount(0)
  host.down = true
  await expect(page.locator('.connection')).toBeVisible({ timeout: 10000 })
  await expect(page.getByRole('heading', { name: "Can't reach your computer" })).toBeVisible({ timeout: 20000 })
  host.down = false
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
})
test('dragging anywhere never moves the page itself', async ({ page }) => {
  await fixture(page)
  await page.goto(`/#/session/${session.id}`)
  await expect(page.getByLabel('Message', { exact: true })).toBeVisible()
  for (const target of ['.composer-bar', '.titlebar', '.conversation']) {
    const box = (await page.locator(target).boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 600)
  }
  await page.evaluate(() => window.scrollTo(0, 400))
  expect(await page.evaluate(() => [window.scrollY, document.scrollingElement!.scrollTop])).toEqual([0, 0])
})
