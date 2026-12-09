import { lazy, Suspense, type ReactNode } from 'react'
import { Outlet, type RouteObject } from 'react-router'
import { ModuleRoute, NotFound, RouteError, SuperAdminOnly } from '../screens/Misc'
import { GuestOnly, RequireAdmin } from '../session/guards'
import { PageFallback } from '../shell/PageFallback'
import { ShellLayout } from '../shell/ShellLayout'
import { CrumbProvider, type RouteHandle } from './crumbs'
import { registry } from './registry'
import { useDocumentTitle } from './title'

const SignIn = lazy(() => import('../screens/SignIn'))
const ChangePassword = lazy(() => import('../screens/ChangePassword'))
const Home = lazy(() => import('../screens/Home'))
const Admins = lazy(() => import('../screens/Admins'))

const page = (node: ReactNode) => <Suspense fallback={<PageFallback />}>{node}</Suspense>
const crumbs = (...list: NonNullable<RouteHandle['crumbs']>): RouteHandle => ({ crumbs: list })

/** A route's page with its tab title, set as soon as the route is entered (before a lazy page loads). */
function Titled({ title, children }: { title: string; children: ReactNode }) {
  useDocumentTitle(title)
  return <>{children}</>
}

export const routes: RouteObject[] = [
  {
    errorElement: <RouteError />,
    children: [
      { element: <GuestOnly><Outlet /></GuestOnly>, children: [{ path: '/sign-in', element: <Titled title="Sign in">{page(<SignIn />)}</Titled> }] },
      { path: '/change-password', element: <RequireAdmin><Titled title="Change password">{page(<ChangePassword />)}</Titled></RequireAdmin> },
      {
        path: '/',
        element: (
          <RequireAdmin>
            <CrumbProvider>
              <ShellLayout />
            </CrumbProvider>
          </RequireAdmin>
        ),
        children: [
          { index: true, element: <Titled title="Home"><Home /></Titled>, handle: crumbs({ label: 'Home' }) },
          { path: 'admins', element: <Titled title="Admins & roles"><SuperAdminOnly><Admins /></SuperAdminOnly></Titled>, handle: crumbs({ label: 'Admins & roles' }) },
          // One route per registered module (ADR 0011); the crumb and the tab title use the registry title,
          // which a module's manifest title should match, until the module names its page. Keyed by the
          // module: moving straight to another module's route must not keep the first one's frame and channel.
          ...registry.map((m) => ({ path: `${m.basePath.slice(1)}/*`, element: <Titled key={m.id} title={m.fallbackTitle}><ModuleRoute entry={m} /></Titled>, handle: crumbs({ label: m.fallbackTitle, to: m.basePath }) })),
          { path: '*', element: <Titled title="Not found"><NotFound /></Titled>, handle: crumbs({ label: 'Not found' }) },
        ],
      },
    ],
  },
]
