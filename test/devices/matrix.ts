/**
 * The devices the web apps are checked on. WebKit is Safari's engine and `isMobile` gives it an
 * iPhone's viewport, touch and user agent, but it is not Safari on an iPhone: the real one, in the
 * iOS Simulator, and Chrome on real Android are separate jobs (docs/device-testing.md).
 */
import { devices, type PlaywrightTestConfig } from '@playwright/test'

type Project = NonNullable<PlaywrightTestConfig['projects']>[number]

export interface Device {
  name: string
  use: NonNullable<Project['use']>
  touch: boolean
  /** iPhones and iPads: iOS Safari's own rules apply (test/devices/layout.ts, zooms-on-focus). */
  ios: boolean
}

const from = (name: string, preset: string, ios = false): Device => {
  const use = devices[preset]
  if (!use) throw new Error(`Playwright has no device called ${preset}`)
  return { name, use, touch: Boolean(use.hasTouch), ios }
}

export const DEVICES: Device[] = [
  from('iphone-se', 'iPhone SE', true), // 320 px: the narrowest screen still in use
  from('iphone-15', 'iPhone 15', true),
  from('iphone-15-landscape', 'iPhone 15 landscape', true),
  from('iphone-15-pro-max', 'iPhone 15 Pro Max', true),
  from('ipad-mini', 'iPad Mini', true),
  from('ipad-pro-landscape', 'iPad Pro 11 landscape', true),
  from('galaxy-s9', 'Galaxy S9+'), // 320 px on Android
  from('pixel-7', 'Pixel 7'),
  from('galaxy-tab', 'Galaxy Tab S4'),
  { name: 'mac-safari', use: { ...devices['Desktop Safari'], viewport: { width: 1440, height: 900 } }, touch: false, ios: false },
  { name: 'windows-firefox', use: { ...devices['Desktop Firefox'], viewport: { width: 1366, height: 768 } }, touch: false, ios: false },
  { name: 'windows-edge', use: { ...devices['Desktop Edge'], channel: 'msedge', viewport: { width: 1536, height: 864 } }, touch: false, ios: false },
  { name: 'windows-chrome', use: { ...devices['Desktop Chrome'], viewport: { width: 1920, height: 1080 } }, touch: false, ios: false },
]

/** Real Chrome on an Android emulator or phone over adb (test/devices/test.ts): the device decides the rest. */
export const ANDROID: Device = { name: 'android-chrome', use: {}, touch: true, ios: false }
export const onAndroid = process.env.DEVICE_TARGET === 'android'

// An emulator that has just started can take ten seconds over its first pages.
const slow: Partial<Project> = { timeout: 90_000, expect: { timeout: 20_000 } }

export const deviceProjects = (): Project[] => (onAndroid ? [ANDROID] : DEVICES).map(({ name, use }) => ({ name, use, ...(onAndroid && slow) }))

export function deviceNamed(name: string): Device {
  const device = [...DEVICES, ANDROID].find((entry) => entry.name === name)
  if (!device) throw new Error(`No device called ${name} in test/devices/matrix.ts`)
  return device
}
