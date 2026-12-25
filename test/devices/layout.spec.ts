import { expect, test } from '@playwright/test'
import { describeIssues, layoutIssues, type LayoutOptions, type LayoutRule } from './layout'

// Each rule on a page that breaks it and on the nearest page that does not. A check that never
// fails proves nothing, so the broken page comes first.

interface Case {
  rule: LayoutRule
  why: string
  broken: string
  sound: string
  options?: LayoutOptions
}

const cases: Case[] = [
  {
    rule: 'sideways-scroll',
    why: 'content wider than the screen',
    broken: '<div style="width:700px">wide</div>',
    sound: '<div style="overflow-x:auto"><div style="width:700px">wide, in its own scroller</div></div>',
  },
  {
    rule: 'off-screen',
    why: 'a button past the right edge',
    broken: '<div style="overflow:hidden;position:relative;height:60px"><button style="position:absolute;left:350px;width:120px">Save</button></div>',
    sound: '<div style="overflow-x:auto;white-space:nowrap"><button style="margin-left:350px;width:120px">Save</button></div>',
  },
  {
    rule: 'covered',
    why: 'a bar over a button that cannot scroll away from it',
    broken: '<div style="height:200px;overflow:hidden"><button style="margin-top:100px">Save</button></div><div style="position:fixed;inset:0;background:#fff">bar</div>',
    sound: '<div style="height:200px"><button style="margin-top:100px">Save</button></div><div style="position:fixed;bottom:0;height:40px;left:0;right:0;background:#fff">bar</div>',
  },
  {
    rule: 'overlap',
    why: 'two buttons sharing pixels',
    broken: '<div style="position:relative;height:80px"><button style="position:absolute;left:0;width:100px">One</button><button style="position:absolute;left:80px;width:100px">Two</button></div>',
    sound: '<button style="width:100px">One</button><button style="width:100px">Two</button>',
  },
  {
    rule: 'crooked-row',
    why: 'one button lower than its neighbour',
    broken: '<div style="display:flex"><button style="height:40px">Cancel</button><button style="height:40px;margin-top:6px">Save</button></div>',
    sound: '<div style="display:flex;align-items:center"><button style="height:32px">Cancel</button><button style="height:40px">Save</button></div>',
  },
  {
    rule: 'cut-off-text',
    why: 'words cut by a fixed width',
    broken: '<p style="width:60px;overflow:hidden;white-space:nowrap">Waiting for review</p>',
    sound: '<p style="width:60px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis">Waiting for review</p>',
  },
  {
    rule: 'small-target',
    why: 'an icon button too small for a finger',
    broken: '<button aria-label="Close" style="width:16px;height:16px;padding:0"></button>',
    sound: '<label style="display:inline-block;padding:8px"><input type="checkbox"> Select</label>',
    options: { touch: true },
  },
  {
    rule: 'zooms-on-focus',
    why: 'a 14 px field on an iPhone',
    broken: '<label>Email <input style="font-size:14px"></label>',
    sound: '<label>Email <input style="font-size:16px"></label>',
    options: { iosZoom: true },
  },
]

for (const { rule, why, broken, sound, options } of cases) {
  test(`${rule}: finds ${why}, and passes a page without it`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 700 })
    const wrap = (body: string) => `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0">${body}`

    await page.setContent(wrap(broken))
    expect((await layoutIssues(page, options)).map((issue) => issue.rule)).toContain(rule)

    await page.setContent(wrap(sound))
    expect(describeIssues(await layoutIssues(page, options))).toEqual([])
  })
}

test('a link stretched over its row is as big as the row', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await page.setContent(
    '<!doctype html><body style="margin:0"><style>a::after{content:"";position:absolute;inset:0}</style><ul style="margin:0;padding:0"><li style="position:relative;height:60px;list-style:none"><a href="#x" style="display:block;font-size:12px;line-height:16px">Kurta</a></li></ul>',
  )
  expect(describeIssues(await layoutIssues(page, { touch: true }))).toEqual([])
})

// MUI's switch: an unseen input three times as wide as the switch, cut to size by the switch itself.
const muiSwitch = (left: number) =>
  `<span style="position:absolute;left:${left}px;top:0;width:58px;height:38px;overflow:hidden"><span style="position:absolute;left:0;top:0;padding:9px;width:20px;height:20px"><input type="checkbox" role="switch" aria-label="Only new" style="position:absolute;left:-100%;top:0;width:300%;height:100%;margin:0;opacity:0"></span></span>`

test('an unseen input counts only as far as its switch shows it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  const body = (left: number, other: string) => `<!doctype html><body style="margin:0"><div style="position:relative;height:60px">${muiSwitch(left)}${other}</div>`
  await page.setContent(body(0, ''))
  expect(describeIssues(await layoutIssues(page, { touch: true }))).toEqual([])
  await page.setContent(body(120, '<button style="position:absolute;left:20px;width:95px;height:40px">Any time</button>'))
  expect(describeIssues(await layoutIssues(page, { touch: true }))).toEqual([])
  // It is still a control: a button on top of the switch itself is found.
  await page.setContent(body(100, '<button style="position:absolute;left:20px;width:95px;height:40px">Any time</button>'))
  expect((await layoutIssues(page)).map((issue) => issue.rule)).toContain('overlap')
})

test('an open dialog is measured instead of the page it covers', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await page.setContent(
    '<!doctype html><body style="margin:0"><button>Behind</button><div role="dialog" aria-label="Sure?" style="position:fixed;inset:0;background:#fff"><button style="margin:40px">Yes</button></div>',
  )
  expect(describeIssues(await layoutIssues(page))).toEqual([])
})
