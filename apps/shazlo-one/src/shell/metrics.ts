// The heights of the shell's sticky header, in px. A module's iframe fills what is left of the
// screen: ShellLayout sets --shell-top to the header's height, and ModuleHost sizes the iframe to
// calc(100dvh - var(--shell-top)), so the page never gets a second scrollbar.
export const TOP = 56
// Phones stack the navy bar and a one-crumb bar.
export const PHONE_CRUMBS = 44
// Inside a module the header gains a row with the module's pages (its links stay 44 px or taller
// on phones, above the row's 1 px rule).
export const MODULE_NAV = 48

// The sidebar, from 900 px.
export const SIDEBAR = 256

// The page's margins: 16 px on phones, 24 px on tablets, 40 px once the page itself is 900 px wide. A
// module uses the same steps for the width of its frame (apps/vendor-admin/src/app/App.tsx), so its
// pages start where the shell's do.
const roomy = `@media (min-width:${900 + SIDEBAR}px)`
export const gutter = { px: { xs: 2, sm: 3 }, [roomy]: { px: 5 } } as const
export const pageFrame = { px: { xs: 2, sm: 3 }, pt: 3, [roomy]: { px: 5, pt: 4 } } as const
export const PAGE_WIDTH = 1200
// The module's pages, whose links bring 12 px of their own.
export const navGutter = { px: 1.5, [roomy]: { px: 3.5 } } as const

export function shellTop({ phone, moduleNav }: { phone: boolean; moduleNav: boolean }): number {
  return (phone ? TOP + PHONE_CRUMBS : TOP) + (moduleNav ? MODULE_NAV : 0)
}
