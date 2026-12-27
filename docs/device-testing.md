# Device testing

Every screen of the seller portal and Shazlo One (with the Vendors module inside it) is opened on 19
devices for each pull request. The screens run on the demo data, so no server or account is needed.
CI: [device-tests.yml](../.github/workflows/device-tests.yml).

| What | Where it runs | How real it is |
| --- | --- | --- |
| 13 phone, tablet and laptop sizes ([matrix.ts](../test/devices/matrix.ts)) | Playwright's Chromium, WebKit and Firefox, and Edge and Chrome on Windows | Real engines at the device's size, touch and pixel ratio. Playwright's WebKit is not Safari. |
| Safari on a Mac, an iPhone and an iPad ([safari.spec.ts](../test/devices/safari.spec.ts)) | A macOS runner: Safari itself, and Safari in the iOS Simulator | Real Safari, driven by Apple's `safaridriver` on the Mac and by [Appium](https://appium.io) in the Simulator. |
| Chrome on Android 14, 15 and 16 | An Android emulator | Real Chrome on real Android. |
| Safari 16.4, the last one an iPhone 8 or X gets ([older.ts](../test/devices/older.ts)) | The engine from Playwright 1.33, on Windows | An old engine at a phone's and an old iPad's size. It finds what newer browsers no longer do wrong. |
| Everything that can be pressed, pressed ([press.ts](../test/devices/press.ts)) | Playwright's Chromium, once as a phone and once as a laptop | Finds a control that does nothing, breaks the page, leads nowhere, or opens a dialog with no way out. Not links that open the mail app. |
| Things that should line up, measured (`e2e-devices/alignment.spec.ts` in each app) | Playwright's Chromium, once as a phone and once as a laptop, stepping through the widths between | Edges, rows and bars that `layout.ts` cannot know belong together. |
| A phone in the hand | Nobody's machine: [the checklist issue](https://github.com/Shazlo-Pvt-Ltd/shazlo-vendor-portal-web/issues/454) | The camera, the photo picker, a slow network and the keyboard's own bar need one. |

## What is checked on every screen

1. It opens, with a heading, and is not blank.
2. [layout.ts](../test/devices/layout.ts) measures what the browser drew and fails on:

   | Rule | Meaning |
   | --- | --- |
   | `sideways-scroll` | the page is wider than the screen |
   | `off-screen` | a button or field is partly outside the screen |
   | `covered` | something sits on top of a button, so it cannot be pressed |
   | `overlap` | two controls share pixels, so one takes the other's presses |
   | `crooked-row` | buttons side by side that are not on one line |
   | `cut-off-text` | words cut by their own box, with no ellipsis |
   | `small-target` | under 24 px on a touch screen (WCAG 2.2, 2.5.8) |
   | `zooms-on-focus` | a field under 16 px on iOS, where Safari zooms in and stays zoomed |

3. axe finds no accessibility problem.
4. There is a way to go somewhere else: a menu, a tab bar or a Back link.

[layout.spec.ts](../test/devices/layout.spec.ts) proves each rule on a small page that breaks it and
on one that does not.

## Run it

One device, both apps (the first run builds and starts the servers):

```sh
cd apps/vendor-portal && npx playwright test -c playwright.devices.config.ts --project=pixel-7
cd apps/shazlo-one && npx playwright test -c playwright.devices.config.ts --project=pixel-7
```

The device names are in [matrix.ts](../test/devices/matrix.ts). The screenshots are written to
`apps/*/test-results/screens/<device>/`; CI keeps them for 7 days as the run's artifacts.

**An Android phone or emulator**, connected with `adb devices` showing it:

```sh
DEVICE_TARGET=android bash .github/scripts/android-device-tests.sh
```

**Safari 16.4** needs the Playwright of its time, in a folder of its own:

```sh
cp -R .github/requirements/playwright-safari-16 ~/old-playwright
npm ci --prefix ~/old-playwright --ignore-scripts
node ~/old-playwright/node_modules/playwright-core/cli.js install webkit
cd apps/vendor-portal && OLD_PLAYWRIGHT=~/old-playwright npx playwright test -c playwright.devices.config.ts --project=mac-safari older-safari
```

**Safari on a Mac**, once `safaridriver --enable` has been run:

```sh
safaridriver -p 4723 &
npx playwright test -c test/devices/playwright.safari.config.ts
```

For an iPhone or iPad, start Appium with its XCUITest driver instead, and name a booted simulator
(`xcrun simctl list devices booted`). The first run builds Appium's helper app, which takes minutes.

```sh
cp -R .github/requirements/appium ~/appium
npm ci --prefix ~/appium --ignore-scripts
APPIUM_HOME=~/appium ~/appium/node_modules/.bin/appium --port 4724 &
SAFARI_DRIVER=http://localhost:4724 SAFARI_UDID=<id> npx playwright test -c test/devices/playwright.safari.config.ts
```

The portal's demo servers send no `Cross-Origin-Opener-Policy`: with it, Safari on a new simulator
never activated the mock API's service worker, so pages stayed blank for about 15 minutes (#494).
Production and `vercel.json` send it, so these runs do not test the portal with that header, and no
run here shows how a real iPhone treats it.

## When it fails

The message names the screen, the rule, the control and the size, for example
`small-target: a "Privacy" (37.4 px by 16 px, needs 24 px)`. Usual fixes:

- a small link: spread `roomToPress` from `@shazlo/ui` into its `sx`;
- a field: do not set a font size under 16 px for touch screens (the theme handles the default);
- a card that opens something: use `stretchSx` so the whole card is the link.
