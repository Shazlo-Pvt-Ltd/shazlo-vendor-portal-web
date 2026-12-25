import { Avatar, Box, Breadcrumbs, Divider, Drawer, IconButton, Link, List, ListItemButton, ListItemIcon, ListItemText, Stack, Typography, useMediaQuery, useTheme } from '@mui/material'
import { brand, emphasis, fontFamily, Logo, radius, roomToPress } from '@shazlo/ui'
import { House, KeyRound, LogOut, Menu, Users, X, type LucideIcon } from 'lucide-react'
import { Suspense, useEffect, useLayoutEffect, useId, useRef, useState, type RefObject } from 'react'
import { Link as RouterLink, Outlet, useLocation, useMatches, useNavigate, useNavigationType } from 'react-router'
import type { RegistryEntry } from '@shazlo/shell-protocol'
import { useModuleBadge, useModuleManifest } from '../api/modules'
import { usePageCrumb, type RouteHandle } from '../app/crumbs'
import { paths } from '../app/paths'
import { currentLink, isModuleHome, moduleFor, registry, resolveModule, type ResolvedModule } from '../app/registry'
import { shellCopy as copy } from '../copy/shell'
import { srOnly } from '../lib/a11y'
import { useSession } from '../session/useSession'
import { gutter, PAGE_WIDTH, pageFrame, PHONE_CRUMBS, shellTop, SIDEBAR, TOP } from './metrics'
import { ModuleNav } from './ModuleNav'
import { PageFallback } from './PageFallback'

// Shazlo One's chrome is navy (design language: "Navy: Shazlo-One shell, sign-in and bulk actions").
const NAVY_TEXT = 'rgba(255, 252, 227, 0.78)'
const NAVY_LINE = 'rgba(255, 252, 227, 0.14)'
const NAVY_HOVER = 'rgba(255, 252, 227, 0.12)'
const amberRing = { outline: `2px solid ${brand.amber}`, outlineOffset: 2 } as const
const onNavy = {
  color: NAVY_TEXT,
  '&:focus-visible': amberRing,
  '@media (hover: hover)': { '&:hover': { bgcolor: NAVY_HOVER } },
} as const

// Rows: a 12 px gutter, then an 18 px icon in a 32 px column, then the label.
const ROW_PL = 12
const ICON = 18
const ICON_COLUMN = 32

type NavLinkProps = {
  to: string
  label: string
  icon: LucideIcon
  active: boolean
  // What aria-current says when the row is active: 'page' when the row's own page is open, 'true' when
  // one of its pages is (a module row, while the top bar marks the page itself).
  current?: 'page' | 'true'
  count?: number
  countLabel?: string
  touch: boolean
  onNavigate?: () => void
}

function NavLink({ to, label, icon: Icon, active, current = 'page', count, countLabel, touch, onNavigate }: NavLinkProps) {
  return (
    <Box component="li" sx={{ listStyle: 'none' }}>
      <ListItemButton
        component={RouterLink}
        to={to}
        onClick={onNavigate}
        aria-current={active ? current : undefined}
        sx={{
          borderRadius: `${radius.control}px`,
          // Touch screens get 44 px rows; the desktop sidebar keeps its tighter rhythm.
          minHeight: touch ? 48 : 40,
          pl: `${ROW_PL}px`,
          pr: 1.5,
          mb: 0.25,
          color: active ? brand.navy : NAVY_TEXT,
          bgcolor: active ? brand.amber : 'transparent',
          '&.Mui-focusVisible': { bgcolor: active ? brand.amber : NAVY_HOVER },
          '&:focus-visible': amberRing,
          '@media (hover: hover)': { '&:hover': { bgcolor: active ? brand.amber : NAVY_HOVER, color: active ? brand.navy : brand.offWhite } },
        }}
      >
        <ListItemIcon sx={{ minWidth: ICON_COLUMN, color: 'inherit' }}>
          <Icon size={ICON} strokeWidth={1.75} aria-hidden="true" />
        </ListItemIcon>
        <ListItemText primary={label} slotProps={{ primary: { variant: 'body1', sx: active ? emphasis.semibold : undefined } }} />
        {count != null && count > 0 && (
          <>
            <Box component="span" sx={srOnly}>{`, ${countLabel ?? count}`}</Box>
            <Box component="span" aria-hidden="true" sx={{ minWidth: 22, height: 20, px: 0.75, borderRadius: 10, bgcolor: active ? brand.navy : brand.amber, color: active ? brand.offWhite : brand.wine, typography: 'caption', display: 'grid', placeItems: 'center', fontVariantNumeric: 'tabular-nums' }}>
              {count}
            </Box>
          </>
        )}
      </ListItemButton>
    </Box>
  )
}

function SectionLabel({ children }: { children: string }) {
  return (
    <Typography component="p" variant="caption" sx={{ color: 'rgba(255, 252, 227, 0.58)', px: 1.5, pt: 2.5, pb: 0.75 }}>
      {children}
    </Typography>
  )
}

// One module's row: its title and icon (from its manifest, or the registry's title until the manifest
// arrives) and its badge from its summary. Its pages are not listed here: the top bar lists them inside
// the module (ModuleNav). The row opens the module's home page and is highlighted on every page of the
// module; it is the current page on the home page, and on another page the top bar marks that page.
function ModuleRow({ entry, touch, onNavigate }: { entry: RegistryEntry; touch: boolean; onNavigate?: () => void }) {
  const { pathname } = useLocation()
  const module = resolveModule(entry, useModuleManifest(entry).data)
  const badge = useModuleBadge(entry)
  const inModule = moduleFor(pathname)?.id === entry.id
  const home = inModule && currentLink(module, pathname) === undefined && isModuleHome(module, pathname)
  return (
    <NavLink touch={touch} onNavigate={onNavigate} to={module.basePath + module.home.path} label={module.title} icon={module.icon} active={inModule} current={home ? 'page' : 'true'} count={badge?.count} countLabel={badge?.label} />
  )
}

// The sections, then the signed-in person. The desktop sidebar and the phone drawer both use it.
function Navigation({ touch, onNavigate }: { touch: boolean; onNavigate?: () => void }) {
  const { admin, can, signOut } = useSession()
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const allowed = registry.filter((m) => can(m.roles))
  const initials = admin?.display_name.split(' ').map((p) => p[0]).join('').slice(0, 2) ?? ''
  const role = admin?.roles.map((r) => copy.roles[r] ?? r).join(', ')
  const link = { touch, onNavigate }
  return (
    <>
      <Box component="nav" aria-label={copy.navLabel} sx={{ flex: 1, overflowY: 'auto', px: 1.5 }}>
        <List disablePadding sx={{ pt: 1.5 }}>
          <NavLink {...link} to={paths.home} label={copy.home} icon={House} active={pathname === paths.home} />
        </List>
        {allowed.length > 0 && <SectionLabel>{copy.modules}</SectionLabel>}
        <List disablePadding>
          {allowed.map((m) => (
            <ModuleRow key={m.id} entry={m} {...link} />
          ))}
        </List>
        {can(['super_admin']) && admin?.roles.includes('super_admin') && (
          <>
            <SectionLabel>{copy.administration}</SectionLabel>
            <List disablePadding>
              <NavLink {...link} to={paths.admins} label={copy.admins} icon={Users} active={pathname.startsWith(paths.admins)} />
            </List>
          </>
        )}
        <SectionLabel>{copy.yourAccount}</SectionLabel>
        <List disablePadding sx={{ pb: 1.5 }}>
          <NavLink {...link} to={paths.changePassword} label={copy.changePassword} icon={KeyRound} active={pathname === paths.changePassword} />
        </List>
      </Box>
      <Divider sx={{ borderColor: NAVY_LINE }} />
      <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', px: 2, py: 1.75 }}>
        <Avatar sx={{ width: 32, height: 32, bgcolor: brand.amber, color: brand.wine, fontSize: 12 }} aria-hidden="true">{initials}</Avatar>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="body1" noWrap title={admin?.display_name} sx={{ color: brand.offWhite }}>{admin?.display_name}</Typography>
          <Typography variant="caption" noWrap component="p" sx={{ color: NAVY_TEXT }}>{role}</Typography>
        </Box>
        <Box
          component="button"
          type="button"
          aria-label={copy.signOut}
          onClick={() => {
            onNavigate?.()
            void signOut().then(() => navigate(paths.signIn, { replace: true }))
          }}
          sx={{ all: 'unset', cursor: 'pointer', display: 'grid', placeItems: 'center', flexShrink: 0, width: touch ? 44 : 36, height: touch ? 44 : 36, borderRadius: '50%', ...onNavy }}
        >
          <LogOut size={18} strokeWidth={1.75} aria-hidden="true" />
        </Box>
      </Stack>
    </>
  )
}

function Sidebar() {
  return (
    <Box component="aside" sx={{ width: SIDEBAR, flexShrink: 0, position: 'sticky', top: 0, height: '100dvh', bgcolor: brand.navy, color: brand.offWhite, display: 'flex', flexDirection: 'column' }}>
      <Box sx={{ px: 2.5, pt: 2.5, pb: 1 }}>
        <Logo product={copy.product} tone="amber" />
      </Box>
      <Navigation touch={false} />
    </Box>
  )
}

function useTrail() {
  const matches = useMatches()
  const pageCrumb = usePageCrumb()
  const crumbs = matches.flatMap((m) => (m.handle as RouteHandle | undefined)?.crumbs ?? [])
  return pageCrumb ? [...crumbs, { label: pageCrumb }] : crumbs
}

// Crumbs stay on one line; a long last one ends in an ellipsis instead of pushing the page sideways,
// and the links before it keep their full width. Phones show the whole trail too, so inside a module
// its title ("Vendors") is always one tap from the module's home page (the bare base path opens it);
// there the link is a 44 px target.
function Crumbs({ touch }: { touch: boolean }) {
  const trail = useTrail()
  return (
    <Breadcrumbs
      aria-label="Breadcrumb"
      separator="›"
      sx={{ minWidth: 0, '& .MuiBreadcrumbs-ol': { flexWrap: 'nowrap' }, '& .MuiBreadcrumbs-li': { minWidth: 0 }, '& .MuiBreadcrumbs-li:has(> a)': { flexShrink: 0 }, '& .MuiBreadcrumbs-separator': { flexShrink: 0 } }}
    >
      {trail.map((c, i) =>
        i < trail.length - 1 && 'to' in c && c.to ? (
          <Link key={c.label} component={RouterLink} to={c.to} underline="hover" color="text.secondary" variant="body2" noWrap sx={touch ? { display: 'flex', alignItems: 'center', minHeight: 44 } : { display: 'block', ...roomToPress }}>{c.label}</Link>
        ) : (
          <Typography key={c.label} variant="body2" noWrap aria-current={i === trail.length - 1 ? 'page' : undefined} sx={{ fontFamily: fontFamily.display }}>{c.label}</Typography>
        ),
      )}
    </Breadcrumbs>
  )
}

// The crumbs and, inside a module, a row with the module's pages under them. The row carries the
// header's bottom rule when it is there.
function TopBar({ module }: { module?: ResolvedModule }) {
  return (
    <Box component="header" sx={{ position: 'sticky', top: 0, zIndex: 5, bgcolor: 'background.paper' }}>
      <Stack direction="row" sx={{ alignItems: 'center', height: TOP, ...gutter, ...(module ? {} : { borderBottom: '1px solid', borderColor: 'divider' }) }}>
        <Crumbs touch={false} />
      </Stack>
      {module && <ModuleNav module={module} phone={false} />}
    </Box>
  )
}

// Below 900 px: a navy bar with the menu button and brand mark, the crumbs under it, inside a
// module a scrolling row with its pages, and the sidebar's navigation in a temporary drawer.
function PhoneBar({ module }: { module?: ResolvedModule }) {
  const location = useLocation()
  const drawerId = useId()
  // The drawer is open for the location it was opened on, so any navigation (a link, Back, the
  // module moving itself) closes it without an effect. Escape and the backdrop close it via onClose.
  const [openAt, setOpenAt] = useState<string | null>(null)
  const open = openAt === location.key
  const close = () => setOpenAt(null)
  return (
    <>
      <Box component="header" sx={{ position: 'sticky', top: 0, zIndex: 5 }}>
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center', height: TOP, px: 1, bgcolor: brand.navy, color: brand.offWhite }}>
          <IconButton aria-label={copy.menu} aria-expanded={open} aria-controls={drawerId} onClick={() => setOpenAt(location.key)} sx={{ width: 44, height: 44, ...onNavy, color: brand.offWhite }}>
            <Menu size={22} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
          <Link component={RouterLink} to={paths.home} aria-label={copy.homeLink} sx={{ display: 'inline-flex', alignItems: 'center', minHeight: 44, px: 0.5, borderRadius: `${radius.control}px`, '&:focus-visible': { outline: `2px solid ${brand.amber}` } }}>
            <Logo product={copy.product} height={26} tone="amber" />
          </Link>
        </Stack>
        <Stack direction="row" sx={{ alignItems: 'center', height: PHONE_CRUMBS, ...gutter, bgcolor: 'background.paper', ...(module ? {} : { borderBottom: '1px solid', borderColor: 'divider' }) }}>
          <Crumbs touch />
        </Stack>
        {module && <ModuleNav module={module} phone />}
      </Box>
      <Drawer
        open={open}
        onClose={close}
        slotProps={{
          paper: {
            id: drawerId,
            role: 'dialog',
            'aria-label': copy.menu,
            sx: { width: 'min(304px, 86vw)', bgcolor: brand.navy, color: brand.offWhite, backgroundImage: 'none', display: 'flex', flexDirection: 'column' },
          },
        }}
      >
        <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', pl: 2.5, pr: 1, height: TOP, flexShrink: 0 }}>
          <Logo product={copy.product} height={26} tone="amber" />
          <IconButton aria-label={copy.closeMenu} onClick={close} sx={{ width: 44, height: 44, ...onNavy }}>
            <X size={20} strokeWidth={1.75} aria-hidden="true" />
          </IconButton>
        </Stack>
        <Navigation touch onNavigate={close} />
      </Drawer>
    </>
  )
}

/**
 * Which page an address is, for moving focus: every path of one module is that module's one page, so
 * navigation inside a module (its own links, or the URL following its title) never pulls focus out of
 * its frame.
 */
export function pageOf(pathname: string): string {
  return moduleFor(pathname)?.basePath ?? pathname
}

// A page opened from a link starts at its top (the browser keeps the old position otherwise), before it
// is painted, so it is never seen part-way down. The browser's own Back is left alone.
function useScrollToTopOnNewPage(pathname: string) {
  const type = useNavigationType()
  const page = pageOf(pathname)
  const lastPage = useRef(page)
  useLayoutEffect(() => {
    if (lastPage.current === page) return
    lastPage.current = page
    if (type !== 'POP') window.scrollTo(0, 0)
  }, [page, type])
}

// After a move to another page (another module counts, a path inside one module does not) the page
// heading takes focus, so a screen reader says where the admin went. Not on the first page, which
// would hide the skip link behind a focused heading.
function useFocusOnNewPage(pathname: string, main: RefObject<HTMLElement | null>) {
  const lastPage = useRef(pageOf(pathname))
  useEffect(() => {
    const page = pageOf(pathname)
    if (lastPage.current === page) return
    lastPage.current = page
    const content = main.current
    if (!content) return
    const focusHeading = () => {
      const heading = content.querySelector<HTMLElement>('h1')
      if (!heading) return false
      if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1')
      heading.focus({ preventScroll: true })
      return true
    }
    if (focusHeading()) return
    // The page's code is still on its way: its heading takes over once it is there, unless the person moved on.
    content.focus({ preventScroll: true })
    const watch = new MutationObserver(() => {
      if (document.activeElement !== content || focusHeading()) watch.disconnect()
    })
    watch.observe(content, { childList: true, subtree: true })
    return () => watch.disconnect()
  }, [pathname, main])
}

// Signed-in layout. Module pages fill the content area edge to edge; shell pages get the usual gutter.
export function ShellLayout() {
  const { pathname } = useLocation()
  const matches = useMatches()
  const main = useRef<HTMLElement>(null)
  useScrollToTopOnNewPage(pathname)
  useFocusOnNewPage(pathname, main)
  const { can } = useSession()
  const theme = useTheme()
  // noSsr reads the query on the first render, so a phone never flashes the desktop sidebar.
  const phone = useMediaQuery(theme.breakpoints.down('md'), { noSsr: true })
  const entry = moduleFor(pathname)
  const inModule = entry !== undefined
  // The top bar lists the module's pages only in a module this admin may open, once its manifest
  // has named them.
  const allowed = entry !== undefined && can(entry.roles)
  const manifest = useModuleManifest(entry, allowed).data
  const resolved = entry && allowed ? resolveModule(entry, manifest) : undefined
  const navModule = resolved && resolved.links.length > 0 ? resolved : undefined
  return (
    <Box sx={{ display: 'flex', minHeight: '100dvh', bgcolor: 'background.default', '--shell-top': `${shellTop({ phone, moduleNav: navModule !== undefined })}px` }}>
      <Link href="#content" sx={{ position: 'absolute', left: 8, top: -48, zIndex: 50, bgcolor: 'background.paper', px: 2, py: 1, '&:focus': { top: 8 } }}>{copy.skip}</Link>
      {!phone && <Sidebar />}
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        {phone ? <PhoneBar module={navModule} /> : <TopBar module={navModule} />}
        <Box component="main" ref={main} id="content" tabIndex={-1} sx={{ flex: 1, minWidth: 0, outline: 'none', ...(inModule ? {} : { ...pageFrame, pb: 8 }) }}>
          <Box sx={inModule ? { height: '100%' } : { maxWidth: PAGE_WIDTH, mx: 'auto' }}>
            {/* Each page's own (a module is one page): with one for all, the page before stays on screen
                until the next one's code has arrived, and a pressed link looks dead. */}
            <Suspense key={matches.at(-1)!.id} fallback={<PageFallback />}>
              <Outlet />
            </Suspense>
          </Box>
        </Box>
      </Box>
    </Box>
  )
}
