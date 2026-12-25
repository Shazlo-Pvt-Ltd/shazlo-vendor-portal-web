import { expect, test, type Page } from '@playwright/test'
import { describePresses, pressEverything } from './press'

// Each fault on a page that has it, and the same page without it.
const open = (page: Page, body: string) => async () => {
  await page.goto('about:blank')
  await page.setContent(`<!doctype html><body><main>${body}</main>`)
  return page
}
const problemsOf = async (page: Page, body: string) => describePresses((await pressEverything(page, { open: open(page, body), lost: /page not found/i })).problems)

const cases = [
  {
    why: 'a button with no handler',
    faulty: '<button>Save</button>',
    problem: 'button "Save" does nothing',
    sound: `<button onclick="this.after('Saved')">Save</button>`,
  },
  {
    why: 'a link to a page that is not there',
    faulty: `<a href="#gone" onclick="document.querySelector('main').append('Page not found')">Help</a>`,
    problem: 'a "Help" leads nowhere (about:blank#gone)',
    sound: `<a href="#help" onclick="document.querySelector('main').append('Help and support')">Help</a>`,
  },
  {
    why: 'a dialog that cannot be closed',
    faulty: `<button onclick="this.insertAdjacentHTML('afterend', '<div role=dialog><button onclick=this.remove()>Delete</button></div>')">Delete</button>`,
    problem: 'button "Delete" opens a dialog with no way to close it',
    sound: `<button onclick="this.insertAdjacentHTML('afterend', '<div role=dialog><button>Delete</button><button>Cancel</button></div>')">Delete</button>`,
  },
  {
    why: 'a press that throws',
    faulty: `<button onclick="this.after('x'); setTimeout(() => { throw new Error('boom') })">Send</button>`,
    problem: 'button "Send" breaks the page (boom)',
    sound: `<button onclick="this.after('Sent')">Send</button>`,
  },
  {
    why: 'a checkbox that does not tick',
    faulty: '<label><input type="checkbox" onclick="event.preventDefault()"> All</label>',
    problem: 'input "All" does nothing',
    sound: `<label><input type="checkbox" onchange="this.parentElement.classList.toggle('on')"> All</label>`,
  },
]

for (const { why, faulty, problem, sound } of cases) {
  test(`finds ${why}, and passes a page without it`, async ({ page }) => {
    expect(await problemsOf(page, faulty)).toEqual([problem])
    expect(await problemsOf(page, sound)).toEqual([])
  })
}

test('a sheet whose only way out shows the results is not a trap', async ({ page }) => {
  const sheet = `<button onclick="this.insertAdjacentHTML('afterend', '<div role=dialog><button>Show 18 products</button></div>')">Filters</button>`
  expect(await problemsOf(page, sheet)).toEqual([])
})

test('waits for a dialog that is still fading in, and never passes an empty screen', async ({ page }) => {
  const fading = `<style>@keyframes in { from { opacity: 0 } }</style><div role="dialog" style="opacity: 0"><button onclick="this.after('Chosen')">Choose a file</button></div><script>setTimeout(() => { const d = document.querySelector('[role=dialog]'); d.style.opacity = ''; d.style.animation = 'in 200ms' }, 300)</script>`
  const { pressed, problems } = await pressEverything(page, { open: open(page, fading), lost: /page not found/i })
  expect(pressed).toEqual(['button "Choose a file"'])
  expect(problems).toEqual([])
})

test('the ring and ripple of a press do not count as doing something', async ({ page }) => {
  const ripple = `<button onclick="this.classList.add('Mui-focusVisible'); this.firstElementChild.append(document.createElement('i'))"><span class="MuiTouchRipple-root"></span>Go</button>`
  expect(await problemsOf(page, ripple)).toEqual(['button "Go" does nothing'])
})

test('leaves out what is disabled, already chosen, or in the bars', async ({ page }) => {
  const body = '</main><nav><a href="#a">Products</a></nav><main><button disabled>Approve</button><button role="tab" aria-selected="true">Open</button><a href="#b" aria-current="page">Here</a>'
  const { pressed } = await pressEverything(page, { open: open(page, body), lost: /page not found/i })
  expect(pressed).toEqual([])
  const withBars = await pressEverything(page, { open: open(page, body), lost: /page not found/i, bars: true })
  expect(withBars.pressed).toEqual(['a "Products"'])
})

test('of a long list, presses the first two rows and the last', async ({ page }) => {
  const rows = Array.from({ length: 10 }, (_, i) => `<li><button onclick="this.after('!')">Row ${i + 1}</button></li>`).join('')
  const { pressed } = await pressEverything(page, { open: open(page, `<ul>${rows}</ul>`), lost: /page not found/i })
  expect(pressed).toEqual(['button "Row 1"', 'button "Row 2"', 'button "Row 10"'])
})
