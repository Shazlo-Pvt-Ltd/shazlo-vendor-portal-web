import { writeFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'
import { DEMO_ADMIN } from '../../apps/shazlo-one/src/mocks/identity'
import { DEMO as DEMO_SELLER } from '../../apps/vendor-portal/e2e/support'
import { measure, measureInput, type LayoutIssue } from './layout'
import { report } from './report'
import { Safari } from './webdriver'

// Real Safari: the Mac's own through safaridriver, or an iPhone's or iPad's in the iOS Simulator
// (SAFARI_UDID) through Appium, which speaks the same protocol. Both apps
// run on their demo data (playwright.safari.config.ts starts them).

const PORTAL = 'http://localhost:5274'
const ONE = 'http://localhost:5192'

const udid = process.env.SAFARI_UDID
const ios = Boolean(udid)
let safari: Safari

test.beforeAll(async () => {
  // Appium builds its helper app for the phone the first time.
  test.setTimeout(ios ? 900_000 : 360_000)
  const phone = { browserName: 'Safari', platformName: 'iOS', 'appium:automationName': 'XCUITest', 'appium:udid': udid, 'appium:isHeadless': true, 'appium:wdaLaunchTimeout': 600_000, 'appium:wdaConnectionTimeout': 600_000, 'appium:webviewConnectTimeout': 60_000, 'appium:newCommandTimeout': 300 }
  safari = await Safari.open(process.env.SAFARI_DRIVER ?? 'http://localhost:4723', ios ? phone : { browserName: 'safari' })
  if (!ios) await safari.resize(1440, 900)
})
test.afterAll(async () => void (await safari?.close()))

/**
 * What a page that draws nothing is doing (#494): whether it loaded and ran its script, how far the
 * demo's mock worker got, and whether that worker and its Cache Storage still answer.
 */
async function state() {
  await safari.run(`
    const asked = (window.__state = { registrations: 'no answer', caches: 'no answer', workerReply: 'no answer' })
    const workers = navigator.serviceWorker
    if (!workers) return
    workers.addEventListener('message', (event) => (asked.workerReply = event.data?.type))
    workers.startMessages()
    workers.getRegistrations().then((all) => {
      asked.registrations = all.map((r) => ({ scope: r.scope, installing: r.installing?.state, waiting: r.waiting?.state, active: r.active?.state }))
      all[0]?.active?.postMessage('INTEGRITY_CHECK_REQUEST')
    }, (error) => (asked.registrations = String(error)))
    window.caches?.keys().then((keys) => (asked.caches = keys), (error) => (asked.caches = String(error)))
  `)
  await new Promise((resolve) => setTimeout(resolve, 3_000))
  return safari.run(`return {
    readyState: document.readyState,
    visibility: document.visibilityState,
    msSinceNavigation: Math.round(performance.now()),
    elementsInRoot: document.getElementById('root')?.childElementCount,
    controller: navigator.serviceWorker?.controller?.scriptURL ?? null,
    ...window.__state,
    loaded: performance.getEntriesByType('resource').map((r) => r.name.replace(location.origin, '') + ' ' + Math.round(r.startTime) + '-' + Math.round(r.responseEnd) + ' ms'),
  }`)
}

test.afterEach(async () => {
  const testInfo = test.info()
  if (!safari || testInfo.status === testInfo.expectedStatus) return
  await safari.enter(null)
  await writeFile(testInfo.outputPath('page.png'), await safari.screenshot())
  console.log(`${testInfo.title} failed on: ${JSON.stringify(await safari.run('return { at: location.href, words: document.body.innerText.slice(0, 600) }'))}`)
  console.log(`${testInfo.title} state: ${JSON.stringify(await state())}`)
})

const measureHere = () => safari.run<LayoutIssue[]>(`return (${measure.toString()})(arguments[0])`, measureInput({ touch: ios, iosZoom: ios }))
const heading = (words = '') =>
  safari.until(`a heading ${words}`, async () => {
    const found = await safari.run<string | null>("return document.querySelector('h1, h2')?.innerText.trim()")
    return found?.startsWith(words) && found
  })
const quiet = () => safari.until('the page to settle', () => safari.run<boolean>("return document.fonts.status === 'loaded' && !document.querySelector('[aria-busy=\"true\"]') && document.getAnimations().every((a) => a.playState !== 'running')"))

async function signIn(url: string, who: { email: string; password: string }, arrived: string) {
  await safari.go(url)
  // Letters typed while the page is still drawing itself are lost.
  await heading()
  await quiet()
  await safari.type('input[type="email"], input[autocomplete="username"]', who.email)
  await safari.type('input[type="password"]', who.password)
  // The iPhone's keyboard covers the lower half of the page until the field loses focus.
  await safari.run('document.activeElement?.blur()')
  await safari.click('button[type="submit"]')
  try {
    await safari.until(`to arrive at ${arrived}`, () => safari.run<boolean>('return location.pathname === arguments[0]', arrived))
  } catch (error) {
    await test.info().attach('where sign-in stopped', { body: await safari.screenshot(), contentType: 'image/png' })
    const page = await safari.run<object>(
      "return { at: location.href, fields: [...document.querySelectorAll('input')].map((i) => i.type + ' holds ' + i.value.length + ' letters'), worker: Boolean(navigator.serviceWorker?.controller), words: document.body.innerText.slice(0, 600) }",
    )
    throw new Error(`${(error as Error).message}\n${JSON.stringify(page, null, 2)}`, { cause: error })
  }
}

/** A rendered page is far heavier than a blank one, which some Safari builds give on CI. */
const expectDrawn = (screen: Buffer) => expect(screen.byteLength, 'the screenshot is not blank').toBeGreaterThan(20_000)

for (const path of ['/login', '/signup', '/forgot-password']) {
  test(`portal ${path}`, async () => {
    const testInfo = test.info()
    await safari.go(PORTAL + path)
    await heading()
    await quiet()
    const screen = await safari.screenshot()
    expectDrawn(screen)
    await report(testInfo, 'portal', await measureHere(), screen)
  })
}

for (const path of ['/', '/brand', '/products', '/review', '/store', '/store/details', '/payouts', '/account', '/account/password', '/team']) {
  test(`portal signed in ${path}`, async () => {
    const testInfo = test.info()
    // Demo mode forgets the session on a reload, so each page is reached through sign-in.
    await signIn(`${PORTAL}/login?next=${encodeURIComponent(path)}`, DEMO_SELLER, path)
    await heading()
    await quiet()
    const screen = await safari.screenshot()
    expectDrawn(screen)
    await report(testInfo, 'portal', await measureHere(), screen)
  })
}

/** Goes to a page inside the app, as a link does. The dev demo's session does not outlive a reload on the iPhone. */
const follow = (path: string) => safari.run("history.pushState(null, '', arguments[0]); dispatchEvent(new PopStateEvent('popstate', { state: null }))", path)

test.describe('Shazlo One', () => {
  test('sign in, and every page of the shell and the Vendors module', async () => {
    const testInfo = test.info()
    test.setTimeout(240_000)
    await signIn(`${ONE}/sign-in`, DEMO_ADMIN, '/')
    const issues: LayoutIssue[] = []
    let screen = await safari.screenshot()
    // A page of the module has a name as well, which the module gives the shell once it has drawn it.
    const pages: { path: string; words: string; name?: string }[] = [
      { path: '/', words: 'Good' },
      { path: '/admins', words: 'Admins & roles' },
      { path: '/vendors/dashboard', words: 'Vendor dashboard', name: 'Dashboard' },
      { path: '/vendors/queue', words: 'Review queue', name: 'Review queue' },
      { path: '/vendors/vendors', words: 'All vendors', name: 'All vendors' },
      { path: '/vendors/publishing', words: 'Publishing', name: 'Publishing to the app' },
    ]
    for (const { path, words, name } of pages) {
      if (path !== '/') await follow(path)
      // Appium enters a frame by evaluating code in the page, which Shazlo One's security policy forbids.
      // There the name says that the module has drawn the page; the Mac and the other suites measure inside it.
      const inModule = name !== undefined && !ios
      if (name !== undefined) await safari.until(`the module to name ${name}`, () => safari.run<boolean>('return document.title.startsWith(arguments[0])', `${name} · Vendors · `))
      if (inModule) await safari.enter(await safari.find('iframe[title="Vendors"]'))
      if (inModule || name === undefined) await heading(words)
      await quiet()
      const found = await measureHere()
      if (inModule) {
        await safari.enter(null)
        found.push(...(await measureHere()))
      }
      issues.push(...found.map((issue) => ({ ...issue, target: `${path} ${issue.target}` })))
      screen = await safari.screenshot()
      expectDrawn(screen)
      await testInfo.attach(path, { body: screen, contentType: 'image/png' })
    }
    await report(testInfo, 'one', issues, screen)
  })
})
