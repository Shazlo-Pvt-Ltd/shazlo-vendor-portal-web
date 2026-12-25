import { Box, Button, CircularProgress, CssBaseline, Stack, ThemeProvider, Typography } from '@mui/material'
import { EmptyIllustration, Logo, theme } from '@shazlo/ui'
import { QueryClientProvider } from '@tanstack/react-query'
import { createContext, Suspense, useContext, useLayoutEffect, useRef, type ReactNode } from 'react'
import { Outlet, RouterProvider, useLocation, useMatches, useNavigationType, type createBrowserRouter } from 'react-router'
import { ModuleRuntime, shellOrigin, useRuntime, type Host } from '../runtime/runtime'
import { RouterContext } from './address'
import { PageFallback } from './PageFallback'

type Router = ReturnType<typeof createBrowserRouter>
type Config = { host: Host; apiUrl: string }
const ConfigContext = createContext<Config | null>(null)

function Panel({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <Stack spacing={1.5} role="alert" sx={{ alignItems: 'center', textAlign: 'center', minHeight: '100dvh', justifyContent: 'center', px: 3 }}>
      <Logo product="One" tone="navy" />
      <EmptyIllustration name="sheet" />
      <Typography variant="h1" component="h1">{title}</Typography>
      <Typography variant="body1" color="textSecondary" sx={{ maxWidth: '46ch' }}>{body}</Typography>
      {action}
    </Stack>
  )
}

// A new page starts at the top. The module is one document inside the shell's iframe, so without
// this a page opened from the shell's menus or a dashboard card keeps the last page's scroll. Tabs
// and filters (same path, new query), the root redirect and the browser's own Back are left alone.
// The shell's moves are replace navigations (runtime.tsx), so those count. Before the page is painted,
// so it is never seen part-way down.
function useScrollToTopOnNewPage() {
  const { pathname, hash } = useLocation()
  const type = useNavigationType()
  const previous = useRef(pathname)
  useLayoutEffect(() => {
    const from = previous.current
    previous.current = pathname
    if (from === pathname || from === '/' || type === 'POP' || hash) return
    window.scrollTo(0, 0)
  }, [pathname, hash, type])
}

// Until the shell sends `auth`, nothing renders that could call the API.
function Gate() {
  useScrollToTopOnNewPage()
  const matches = useMatches()
  const { status, queryClient } = useRuntime()
  if (status === 'standalone') {
    const shell = shellOrigin()
    return <Panel title="Open this in Shazlo One" body="The vendor review module only works inside Shazlo One, which signs you in and keeps your session." action={<Button variant="contained" href={`${shell}/vendors${window.location.pathname}`}>Open Shazlo One</Button>} />
  }
  if (status === 'ended') return <Panel title="Your session ended" body="Shazlo One stopped sending a session to this module. Reload Shazlo One to sign in again." />
  if (status === 'misconfigured') return <Panel title="This module is not set up correctly" body="It does not know which Shazlo One to trust, so it will not start. Tell the platform team." />
  if (status === 'waiting') {
    return (
      <Box role="status" aria-label="Connecting to Shazlo One" sx={{ minHeight: '100dvh', display: 'grid', placeItems: 'center' }}>
        <CircularProgress size={28} aria-hidden="true" />
      </Box>
    )
  }
  return (
    <QueryClientProvider client={queryClient}>
      {/* The same margins and width as the shell's own pages (apps/shazlo-one/src/shell/metrics.ts).
          Page titles wrap between words, never inside one (the shared header allows any break). */}
      <Box component="main" sx={{ px: { xs: 2, sm: 3, md: 5 }, pt: { xs: 3, md: 4 }, pb: 8, '& h1': { overflowWrap: 'break-word', hyphens: 'none', minWidth: 0, maxWidth: '100%' } }}>
        <Box sx={{ maxWidth: 1200, mx: 'auto' }}>
          {/* Each page's own: with one for all, the page before stays on screen until the next one's
              code has arrived, and a pressed link looks dead. */}
          <Suspense key={matches.at(-1)!.id} fallback={<PageFallback />}>
            <Outlet />
          </Suspense>
        </Box>
      </Box>
    </QueryClientProvider>
  )
}

export function ModuleRoot() {
  const config = useContext(ConfigContext)!
  return (
    <ModuleRuntime host={config.host} apiUrl={config.apiUrl}>
      <Gate />
    </ModuleRuntime>
  )
}

export function App({ host, apiUrl, router }: Config & { router: Router }) {
  return (
    <ConfigContext.Provider value={{ host, apiUrl }}>
      <ThemeProvider theme={theme}>
        <CssBaseline />
        <RouterContext value={router}>
          <RouterProvider router={router} />
        </RouterContext>
      </ThemeProvider>
    </ConfigContext.Provider>
  )
}
