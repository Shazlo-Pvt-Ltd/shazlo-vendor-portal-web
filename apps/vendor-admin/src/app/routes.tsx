import { Button } from '@mui/material'
import { EmptyState } from '@shazlo/ui'
import { lazy } from 'react'
import { Link as RouterLink, Navigate, useRouteError, type RouteObject } from 'react-router'
import { useModuleTitle } from '../runtime/runtime'
import { ModuleRoot } from './App'

const Dashboard = lazy(() => import('../screens/dashboard/Dashboard'))
const ReviewQueue = lazy(() => import('../screens/queue/ReviewQueue'))
const ProductReview = lazy(() => import('../screens/review/ProductReview'))
const BrandReview = lazy(() => import('../screens/review/BrandReview'))
const VendorList = lazy(() => import('../screens/vendors/VendorList'))
const VendorDetail = lazy(() => import('../screens/vendors/VendorDetail'))
const Publishing = lazy(() => import('../screens/publishing/Publishing'))
const OrderList = lazy(() => import('../screens/orders/OrderList'))
const OrderDetail = lazy(() => import('../screens/orders/OrderDetail'))

export const modulePaths = {
  // The module's landing page: Shazlo One opens it when an admin clicks Vendors.
  dashboard: '/dashboard',
  queue: '/queue',
  product: (id: string) => `/review/product/${id}`,
  // Both take the review's id (a queue item's `id`), not the product's or the vendor's.
  brand: (reviewId: string) => `/review/brand/${reviewId}`,
  vendors: '/vendors',
  vendor: (id: string) => `/vendors/${id}`,
  // Vendors whose proposed commission waits for Shazlo.
  rates: '/vendors?commission=proposed',
  publishing: '/publishing',
  orders: '/orders',
  order: (id: string) => `/orders/${id}`,
} as const

function NotFound() {
  useModuleTitle('Not found')
  return <EmptyState level={1} illustration="box" title="We could not find that page" body="The link may be old. Use the links under Vendors in the menu." action={<Button variant="contained" component={RouterLink} to={modulePaths.dashboard}>Open the vendor dashboard</Button>} />
}

function RouteError() {
  const error = useRouteError()
  if (import.meta.env.DEV) console.error(error)
  return <EmptyState level={1} illustration="sheet" title="This page did not load" body="Something went wrong on our side. Reload the page; nothing you decided is lost." action={<Button variant="contained" onClick={() => window.location.reload()}>Reload page</Button>} />
}

export const routes: RouteObject[] = [
  {
    element: <ModuleRoot />,
    errorElement: <RouteError />,
    children: [
      { index: true, element: <Navigate to={modulePaths.dashboard} replace /> },
      { path: 'dashboard', element: <Dashboard /> },
      { path: 'queue', element: <ReviewQueue /> },
      { path: 'review/product/:id', element: <ProductReview /> },
      { path: 'review/brand/:id', element: <BrandReview /> },
      { path: 'vendors', element: <VendorList /> },
      { path: 'vendors/:id', element: <VendorDetail /> },
      { path: 'publishing', element: <Publishing /> },
      { path: 'orders', element: <OrderList /> },
      { path: 'orders/:id', element: <OrderDetail /> },
      { path: '*', element: <NotFound /> },
    ],
  },
]
