import { Avatar, Box, Breadcrumbs, Divider, IconButton, Link, List, ListItemButton, ListItemIcon, ListItemText, Stack, Typography } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import { Banner, brand, Logo, neutral, radius, roomToPress } from '@shazlo/ui'
import { ChevronLeft, CircleUserRound, ExternalLink, FileSpreadsheet, HelpCircle, History, House, Landmark, LayoutGrid, LogOut, Package, ShoppingBag, SlidersHorizontal, Store, Users, type LucideIcon } from 'lucide-react'
import { Suspense, useEffect, useRef, type ReactNode } from 'react'
import { Link as RouterLink, Outlet, useLocation, useMatches, useNavigationType } from 'react-router'
import { useNewOrders, useSummary } from '../api/queries'
import { usePageCrumb, type RouteHandle } from '../app/crumbs'
import { paths } from '../app/paths'
import { frameCopy } from '../copy/frame'
import { ordersCopy } from '../copy/orders'
import { shellCopy as copy } from '../copy/shell'
import { srOnly } from '../lib/a11y'
import { useSession } from '../session/AuthProvider'
import { useSignOut } from '../session/useSignOut'
import { GUTTER, PAGE_END, RAIL_WIDTH, SIDEBAR_WIDTH, TAB_BAR_HEIGHT, useNavMode, type NavMode } from './layout'
import { NotificationsMenu } from './NotificationsMenu'
import { PageFallback } from './PageFallback'
import { usePageHeadingFocus } from './pageFocus'
import { SectionBoundary } from './SectionBoundary'
import { TaskProvider, useTaskState, type ResolvedBack } from './task'

type NavItem = { to: string; label: string; icon: LucideIcon; match: (path: string) => boolean; count?: number; countLabel?: (n: number) => string }

const under = (path: string, base: string) => path === base || path.startsWith(`${base}/`)
const isHome = (p: string) => p === paths.overview
const isProducts = (p: string) => under(p, paths.products) && p !== paths.bulkImport
const isOrders = (p: string) => under(p, paths.orders)
const isStoreDetails = (p: string) => under(p, paths.store)
const isAccount = (p: string) => under(p, paths.account) || under(p, paths.team) || under(p, paths.payouts) || under(p, paths.help)

// Active state: a navy marker with the label in ink. Never yellow: cream or amber on the off-white
// bars is under 1.5:1, so it would not read as "you are here" (WCAG 1.4.11).
const NAVY_TINT = alpha(brand.navy, 0.08)
const NAVY_HOVER = alpha(brand.navy, 0.05)

// Bodoni (the theme's heading face) at a body size: the current section, the store, the last crumb.
const display = (size: 'body1' | 'body2') => (t: Theme) => ({
  fontSize: t.typography[size].fontSize,
  lineHeight: t.typography[size].lineHeight,
  fontWeight: 400,
  letterSpacing: 0,
})

// Orders, with the number waiting to be confirmed while there are any.
function useOrdersItem(): NavItem {
  const waiting = useNewOrders().data?.count
  return { to: paths.orders, label: copy.orders, icon: ShoppingBag, count: waiting || undefined, countLabel: ordersCopy.navCount, match: isOrders }
}

// The count on a tab or rail icon. The link's name says it in words ("Orders, 2 new").
function CountBadge({ count }: { count: number }) {
  return (
    <Box component="span" aria-hidden="true" sx={{ position: 'absolute', top: -2, right: 6, minWidth: 18, height: 18, px: 0.5, borderRadius: 9, display: 'grid', placeItems: 'center', bgcolor: brand.cream, color: brand.brown, border: `1px solid ${brand.brown}`, typography: 'caption', fontSize: 11, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>
      {count > 99 ? '99+' : count}
    </Box>
  )
}

// ---- desktop (1024 px and wider): the Build 2 sidebar ----------------------------------------

function useSidebarNav() {
  const summary = useSummary().data
  const { role } = useSession()
  const orders = useOrdersItem()
  const main: NavItem[] = [
    { to: paths.overview, label: copy.home, icon: LayoutGrid, match: isHome },
    { to: paths.brand, label: copy.brand, icon: Store, match: (p) => under(p, paths.brand) },
    { to: paths.products, label: copy.products, icon: Package, count: summary?.products.all, match: isProducts },
    orders,
    { to: paths.bulkImport, label: copy.bulkImport, icon: FileSpreadsheet, match: (p) => p === paths.bulkImport },
    { to: paths.review, label: copy.review, icon: History, count: summary?.reviews_waiting, countLabel: copy.reviewCount, match: (p) => under(p, paths.review) },
  ]
  const more: NavItem[] = [
    { to: paths.storeDetails, label: copy.storeDetails, icon: SlidersHorizontal, match: isStoreDetails },
    // Payouts and Team are the owner's: staff never see them (the pages themselves are guarded too).
    ...(role === 'owner'
      ? [
          { to: paths.payouts, label: copy.payouts, icon: Landmark, match: (p: string) => under(p, paths.payouts) },
          { to: paths.team, label: copy.team, icon: Users, match: (p: string) => under(p, paths.team) },
        ]
      : []),
    { to: paths.account, label: copy.account, icon: CircleUserRound, match: (p) => under(p, paths.account) },
    { to: paths.help, label: copy.help, icon: HelpCircle, match: (p) => under(p, paths.help) },
  ]
  return { main, more }
}

function initials(text: string) {
  return text
    .split(/[\s._@-]+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}

function SideNavItem({ item, active }: { item: NavItem; active: boolean }) {
  const Icon = item.icon
  return (
    <li>
      <ListItemButton
        component={RouterLink}
        to={item.to}
        aria-current={active ? 'page' : undefined}
        sx={{
          borderRadius: `${radius.control}px`,
          minHeight: 40,
          px: 1.5,
          mb: 0.25,
          color: neutral.ink,
          bgcolor: active ? NAVY_TINT : 'transparent',
          boxShadow: active ? `inset 3px 0 0 ${brand.navy}` : 'none',
          '@media (hover: hover)': { '&:hover': { bgcolor: active ? NAVY_TINT : NAVY_HOVER } },
        }}
      >
        <ListItemIcon sx={{ minWidth: 32, color: active ? brand.navy : 'inherit' }}>
          <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
        </ListItemIcon>
        <ListItemText primary={item.label} slotProps={{ primary: active ? { variant: 'h3', component: 'span', sx: display('body1') } : { variant: 'body1' } }} />
        {item.count != null && (
          <>
            {/* Read as "Review status, 5 in review"; the visible number is the short form. */}
            <Box component="span" sx={srOnly}>
              {`, ${item.countLabel ? item.countLabel(item.count) : item.count}`}
            </Box>
            <Typography variant="caption" color="textSecondary" sx={{ fontVariantNumeric: 'tabular-nums' }} aria-hidden="true">
              {item.count}
            </Typography>
          </>
        )}
      </ListItemButton>
    </li>
  )
}

const avatarSx = { width: 32, height: 32, bgcolor: brand.cream, color: brand.brown, fontSize: 12 } as const

function sellerStatus(status: string | undefined): string {
  if (status === 'approved') return copy.approvedSeller
  if (status === 'pending') return copy.pendingSeller
  return copy.suspendedSeller
}

// The store the seller works on, from the session (no extra request).
function StoreCard() {
  const { vendor } = useSession()
  const name = vendor?.name ?? ''
  return (
    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', mx: 1.5, p: 1.5, border: `1px solid ${neutral.line}`, borderRadius: `${radius.card}px`, bgcolor: neutral.surface }}>
      <Avatar sx={avatarSx} aria-hidden="true">
        {initials(name)}
      </Avatar>
      <Box sx={{ minWidth: 0 }}>
        <Typography variant="h3" component="p" noWrap sx={display('body1')} title={name}>
          {name}
        </Typography>
        <Typography variant="caption" color="textSecondary">
          {sellerStatus(vendor?.status)}
        </Typography>
      </Box>
    </Stack>
  )
}

// Who is signed in, from the session, and Sign out.
function UserFooter({ onSignOut }: { onSignOut: () => void }) {
  const { user, role } = useSession()
  const email = user?.email ?? ''
  return (
    <Stack direction="row" spacing={1.5} sx={{ alignItems: 'center', px: 2, py: 1.5, borderTop: `1px solid ${neutral.line}` }}>
      <Avatar sx={avatarSx} aria-hidden="true">
        {initials(email.split('@')[0] ?? '')}
      </Avatar>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="body1" noWrap title={email}>
          {email}
        </Typography>
        <Typography variant="caption" color="textSecondary">
          {role === 'owner' ? copy.owner : copy.staff}
        </Typography>
      </Box>
      <IconButton aria-label={copy.signOut} onClick={onSignOut} sx={{ color: neutral.inkSecondary }}>
        <LogOut size={18} strokeWidth={1.75} aria-hidden="true" />
      </IconButton>
    </Stack>
  )
}

function Sidebar({ onSignOut }: { onSignOut: () => void }) {
  const { main, more } = useSidebarNav()
  const { pathname } = useLocation()
  return (
    <Box component="aside" data-nav="sidebar" sx={{ width: SIDEBAR_WIDTH, flexShrink: 0, position: 'sticky', top: 0, height: '100dvh', display: 'flex', flexDirection: 'column', bgcolor: neutral.surface, borderRight: `1px solid ${neutral.line}` }}>
      <Box sx={{ px: 2.5, pt: 2.5, pb: 2 }}>
        <Logo product="Seller" />
      </Box>
      <StoreCard />
      <Box component="nav" aria-label={copy.sectionsLabel} sx={{ flex: 1, overflowY: 'auto', px: 1.5, pt: 2 }}>
        <List disablePadding>
          {main.map((item) => (
            <SideNavItem key={item.to} item={item} active={item.match(pathname)} />
          ))}
        </List>
        <Divider sx={{ my: 1.5 }} />
        <List disablePadding>
          {more.map((item) => (
            <SideNavItem key={item.to} item={item} active={item.match(pathname)} />
          ))}
        </List>
      </Box>
      <UserFooter onSignOut={onSignOut} />
    </Box>
  )
}

// ---- tablet (600–1023 px): a navigation rail ---------------------------------------------------

const RAIL_HOME: NavItem = { to: paths.overview, label: copy.home, icon: House, match: (p) => isHome(p) }
const RAIL: NavItem[] = [
  { to: paths.products, label: copy.products, icon: Package, match: (p) => under(p, paths.products) },
  { to: paths.review, label: copy.reviewShort, icon: History, match: (p) => under(p, paths.review) },
  { to: paths.brand, label: copy.brand, icon: Store, match: (p) => under(p, paths.brand) },
  { to: paths.storeDetails, label: copy.storeDetails, icon: SlidersHorizontal, match: isStoreDetails },
  { to: paths.account, label: copy.account, icon: CircleUserRound, match: isAccount },
]

// The icon sits in a pill; the current place gets a navy pill with an off-white icon (11:1).
function NavIcon({ icon: Icon, active, width, count }: { icon: LucideIcon; active: boolean; width: number; count?: number }) {
  return (
    <Box component="span" sx={{ position: 'relative', display: 'grid', placeItems: 'center', width, height: 30, borderRadius: 15, bgcolor: active ? brand.navy : 'transparent', color: active ? brand.offWhite : 'inherit' }}>
      <Icon size={20} strokeWidth={1.75} aria-hidden="true" />
      {count != null && <CountBadge count={count} />}
    </Box>
  )
}

// Read after the label of a tab or rail item that has a count.
function SpokenCount({ item }: { item: NavItem }) {
  if (item.count == null || !item.countLabel) return null
  return (
    <Box component="span" sx={srOnly}>
      {`, ${item.countLabel(item.count)}`}
    </Box>
  )
}

const navLinkSx = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 0.5,
  textDecoration: 'none',
  typography: 'caption',
  textAlign: 'center',
  borderRadius: `${radius.control}px`,
} as const

function NavRail() {
  const { pathname } = useLocation()
  const orders = useOrdersItem()
  return (
    <Box
      component="aside"
      data-nav="rail"
      sx={{ width: `calc(${RAIL_WIDTH}px + env(safe-area-inset-left, 0px))`, pl: 'env(safe-area-inset-left, 0px)', flexShrink: 0, position: 'sticky', top: 0, height: '100dvh', display: 'flex', flexDirection: 'column', bgcolor: neutral.surface, borderRight: `1px solid ${neutral.line}` }}
    >
      <Box sx={{ display: 'grid', placeItems: 'center', height: 56, flexShrink: 0, pt: 'env(safe-area-inset-top, 0px)' }}>
        <Logo height={18} />
      </Box>
      <Box component="nav" aria-label={copy.sectionsLabel} sx={{ flex: 1, overflowY: 'auto', pt: 1 }}>
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
          {[RAIL_HOME, orders, ...RAIL].map((item) => {
            const active = item.match(pathname)
            return (
              <li key={item.to}>
                <Box component={RouterLink} to={item.to} aria-current={active ? 'page' : undefined} sx={{ ...navLinkSx, minHeight: 60, mx: 0.5, px: 0.5, py: 0.75, color: active ? neutral.ink : neutral.inkSecondary }}>
                  <NavIcon icon={item.icon} active={active} width={52} count={item.count} />
                  {item.label}
                  <SpokenCount item={item} />
                </Box>
              </li>
            )
          })}
        </Box>
      </Box>
    </Box>
  )
}

// ---- phone (under 600 px): bottom tab bar ------------------------------------------------------

// Places, not actions (Apple HIG): no Add tab. The one badge is the orders waiting to be confirmed
// (docs/decisions/orders-and-payouts.md). Review lives under Home on phones.
const TAB_HOME: NavItem = { to: paths.overview, label: copy.home, icon: House, match: (p) => isHome(p) || under(p, paths.review) }
const TABS: NavItem[] = [
  { to: paths.products, label: copy.products, icon: Package, match: (p) => under(p, paths.products) },
  { to: paths.store, label: copy.store, icon: Store, match: (p) => isStoreDetails(p) || under(p, paths.brand) },
  { to: paths.account, label: copy.account, icon: CircleUserRound, match: isAccount },
]

function TabBar() {
  const { pathname } = useLocation()
  const orders = useOrdersItem()
  return (
    <Box
      component="nav"
      aria-label={copy.mobileLabel}
      sx={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 20, bgcolor: neutral.surface, borderTop: `1px solid ${neutral.line}`, pb: 'env(safe-area-inset-bottom, 0px)', px: 'env(safe-area-inset-left, 0px)' }}
    >
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex' }}>
        {[TAB_HOME, orders, ...TABS].map((item) => {
          const active = item.match(pathname)
          return (
            <Box component="li" key={item.to} sx={{ flex: 1, minWidth: 0 }}>
              <Box component={RouterLink} to={item.to} aria-current={active ? 'page' : undefined} sx={{ ...navLinkSx, height: TAB_BAR_HEIGHT, color: active ? neutral.ink : neutral.inkSecondary }}>
                <NavIcon icon={item.icon} active={active} width={56} count={item.count} />
                {item.label}
                <SpokenCount item={item} />
              </Box>
            </Box>
          )
        })}
      </Box>
    </Box>
  )
}

// ---- top bar -------------------------------------------------------------------------------------

function BackLink({ back }: { back: ResolvedBack }) {
  const content = (
    <>
      <ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" />
      {copy.back}
      {back.label && (
        <Box component="span" sx={srOnly}>
          {copy.backTo(back.label)}
        </Box>
      )}
    </>
  )
  const sx = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    minHeight: 44,
    pl: 0.5,
    pr: 1.5,
    ml: -1,
    color: neutral.ink,
    typography: 'body1',
    textDecoration: 'none',
    border: 0,
    bgcolor: 'transparent',
    cursor: 'pointer',
    borderRadius: `${radius.control}px`,
    '@media (hover: hover)': { '&:hover': { textDecoration: 'underline' } },
  } as const
  return 'to' in back ? (
    <Box component={RouterLink} to={back.to} sx={sx}>
      {content}
    </Box>
  ) : (
    <Box component="button" type="button" onClick={back.onClick} sx={{ ...sx, font: 'inherit' }}>
      {content}
    </Box>
  )
}

function Trail() {
  const matches = useMatches()
  const pageCrumb = usePageCrumb()
  const crumbs = matches.flatMap((m) => (m.handle as RouteHandle | undefined)?.crumbs ?? [])
  const trail = pageCrumb ? [...crumbs, { label: pageCrumb }] : crumbs
  return (
    <Breadcrumbs aria-label="Breadcrumb" separator="›" sx={{ flex: 1, minWidth: 0, '& ol': { flexWrap: 'nowrap' }, '& li': { flexShrink: 0 }, '& li:last-of-type': { flexShrink: 1, minWidth: 0 } }}>
      {trail.map((c, i) =>
        i < trail.length - 1 && 'to' in c && c.to ? (
          <Link key={c.label} component={RouterLink} to={c.to} underline="hover" color="text.secondary" variant="body2">
            {c.label}
          </Link>
        ) : (
          <Typography key={c.label} variant="h3" component="span" noWrap title={c.label} aria-current={i === trail.length - 1 ? 'page' : undefined} sx={[display('body2'), { display: 'block' }]}>
            {c.label}
          </Typography>
        ),
      )}
    </Breadcrumbs>
  )
}

// Phones: the logo on the four tab pages, Back on inner pages, and only Back in a full-screen task.
// Wider screens: the breadcrumb trail.
function TopBar({ mode, fullScreen, back }: { mode: NavMode; fullScreen: boolean; back: ResolvedBack | null }) {
  const { pathname } = useLocation()
  const phone = mode === 'phone'
  const gutter = GUTTER[mode]
  return (
    <Stack
      component="header"
      direction="row"
      spacing={2}
      sx={{
        alignItems: 'center',
        minHeight: 56,
        pt: 'env(safe-area-inset-top, 0px)',
        pl: `${gutter}px`,
        pr: `max(${gutter}px, env(safe-area-inset-right, 0px))`,
        borderBottom: `1px solid ${neutral.line}`,
        bgcolor: neutral.surface,
        position: 'sticky',
        top: 0,
        zIndex: 10,
      }}
    >
      {phone ? (
        <Box sx={{ flex: 1, minWidth: 0 }}>{back ? <BackLink back={back} /> : <Logo product="Seller" height={24} />}</Box>
      ) : (
        <Trail />
      )}
      {mode === 'desktop' && pathname === paths.overview && (
        <Link component={RouterLink} to={paths.brand} underline="hover" variant="body2" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, color: neutral.ink, ...roomToPress }}>
          <ExternalLink size={14} aria-hidden="true" />
          {copy.viewLivePage}
        </Link>
      )}
      {!(phone && fullScreen) && <NotificationsMenu />}
    </Stack>
  )
}

// ---- the shell -----------------------------------------------------------------------------------

// A page opened from a link or tab starts at the top (the browser keeps the old scroll position
// otherwise). Back/forward and replace navigations (an editor adopting its new address) are left
// alone, and so is Bulk import, which opens as a dialog over Products.
function useScrollToTopOnNewPage() {
  const { pathname, hash } = useLocation()
  const type = useNavigationType()
  const previous = useRef(pathname)
  useEffect(() => {
    const from = previous.current
    previous.current = pathname
    if (from === pathname || type !== 'PUSH' || hash) return
    if (from === paths.bulkImport || pathname === paths.bulkImport) return
    window.scrollTo(0, 0)
  }, [pathname, hash, type])
}

// Links like /store/details#commission: pages load lazily and then fetch, so wait for the target to
// appear (up to 5 s) before scrolling to it. The sticky top bar is cleared by scroll-padding-top.
function useScrollToHash() {
  const { hash, key } = useLocation()
  useEffect(() => {
    if (!hash) return
    const id = decodeURIComponent(hash.slice(1))
    const target = () => document.getElementById(id)
    const found = target()
    if (found) {
      found.scrollIntoView?.({ block: 'start' })
      return
    }
    const observer = new MutationObserver(() => {
      const el = target()
      if (!el) return
      observer.disconnect()
      el.scrollIntoView?.({ block: 'start' })
    })
    observer.observe(document.body, { childList: true, subtree: true })
    const stop = window.setTimeout(() => observer.disconnect(), 5000)
    return () => {
      observer.disconnect()
      window.clearTimeout(stop)
    }
  }, [hash, key])
}

// A vendor whose application is in review can prepare everything; Home says where they stand.
function PendingNotice() {
  const { vendor } = useSession()
  const { pathname } = useLocation()
  if (vendor?.status !== 'pending' || pathname !== paths.overview) return null
  return (
    <Box sx={{ mb: { xs: 2.5, md: 3 } }}>
      <Banner tone="info" title={frameCopy.pending.title}>
        {frameCopy.pending.body}
      </Banner>
    </Box>
  )
}

function Layout({ children }: { children?: ReactNode }) {
  const mode = useNavMode()
  const { fullScreen, back } = useTaskState()
  const signOut = useSignOut()
  const { pathname } = useLocation()
  const handleSignOut = () => void signOut()
  const phone = mode === 'phone'
  const tabBar = phone && !fullScreen
  const gutter = GUTTER[mode]
  useScrollToHash()
  useScrollToTopOnNewPage()
  usePageHeadingFocus()

  // Full-screen tasks are forms: no accidental pull-to-refresh (see SellerGlobalStyles).
  useEffect(() => {
    if (!fullScreen) return
    const html = document.documentElement
    html.setAttribute('data-task', '')
    return () => html.removeAttribute('data-task')
  }, [fullScreen])

  return (
    <Box data-nav-mode={mode} data-full-screen={fullScreen ? '' : undefined} sx={{ display: 'flex', minHeight: '100dvh', bgcolor: neutral.canvas }}>
      <Link href="#content" sx={{ position: 'absolute', left: 8, top: -48, zIndex: 50, bgcolor: neutral.surface, px: 2, py: 1, '&:focus': { top: 8 } }}>
        {copy.skipToContent}
      </Link>
      {mode === 'desktop' && <Sidebar onSignOut={handleSignOut} />}
      {mode === 'tablet' && <NavRail />}
      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <TopBar mode={mode} fullScreen={fullScreen} back={back} />
        <Box
          component="main"
          id="content"
          tabIndex={-1}
          sx={{
            flex: 1,
            outline: 'none',
            pl: `${gutter}px`,
            pr: `max(${gutter}px, env(safe-area-inset-right, 0px))`,
            pt: phone ? 2.5 : 4,
            pb: tabBar ? PAGE_END.phoneTabs : phone ? PAGE_END.phoneTask : PAGE_END.wide,
          }}
        >
          <Box sx={{ maxWidth: 1200, mx: 'auto' }}>
            <PendingNotice />
            {/* One broken page leaves the bars standing; another page clears it. */}
            <SectionBoundary resetKey={pathname}>
              <Suspense fallback={<PageFallback />}>{children ?? <Outlet />}</Suspense>
            </SectionBoundary>
          </Box>
        </Box>
      </Box>
      {tabBar && <TabBar />}
    </Box>
  )
}

// Layout for every signed-in page. Navigation follows the window width (./layout.ts): a bottom tab bar
// on phones, a rail on tablets, the sidebar on desktops. Full-screen tasks: ./task.tsx.
// Who is signed in comes from the session (src/session); signing out goes through it too.
export function AppShell({ children }: { children?: ReactNode }) {
  return (
    <TaskProvider>
      <Layout>{children}</Layout>
    </TaskProvider>
  )
}
