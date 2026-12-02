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
test('pairing occurs inside the app and credentials are not stored in localStorage', async ({ page }) => {
  await fixture(page, false)
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Pair this phone' })).toBeVisible()
  await page.screenshot({ path: '/tmp/m4code-mobile-pair.png' })
  await page.getByLabel('Pairing code').fill('123456')
  await page.getByRole('button', { name: 'Pair this device' }).click()
  await expect(page.getByRole('heading', { name: 'Sessions', exact: true })).toBeVisible()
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
