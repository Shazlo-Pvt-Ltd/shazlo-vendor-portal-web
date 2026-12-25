import { Button } from '@mui/material'
import { Banner, PageHeader } from '@shazlo/ui'
import { useEffect, type ReactNode } from 'react'
import { Navigate } from 'react-router'
import { useMe, useStoreDetails } from '../../api/queries'
import { paths } from '../../app/paths'
import { storeCopy as copy } from '../../copy/store'
import { useSession } from '../../session/AuthProvider'
import { wasPayoutShown } from '../../shell/memory'
import { PageFallback } from '../../shell/PageFallback'
import { touch } from '../store/topics/controls'

// Payouts come before the catalogue: vendor-api refuses to add a product without one
// (409 payout_required), so these gates take the seller to Payouts before they start.

/**
 * The pages that add products. With `adding` off it only loads the store details, so that
 * Products and Bulk import share one tree and the list keeps its state between them. `title` names
 * the page while the gate stands in for it.
 */
export function CatalogGate({ adding, title = '', children }: { adding: boolean; title?: string; children: ReactNode }) {
  const details = useStoreDetails()
  if (!adding || details.data?.payout) return children
  if (details.isPending) return <PageFallback />
  if (!details.data) {
    return (
      <>
        <PageHeader title={title} />
        <Banner
          tone="error"
          title={copy.page.loadError}
          action={
            <Button variant="outlined" onClick={() => void details.refetch()} disabled={details.isFetching} sx={touch}>
              {copy.page.retry}
            </Button>
          }
        >
          {details.error.message}
        </Banner>
      </>
    )
  }
  return <PayoutNeeded title={title} />
}

/** No payout as far as this tab knows. Another tab may have just saved one, so ask once more first. */
function PayoutNeeded({ title }: { title: string }) {
  const owner = useSession().role === 'owner'
  const { data, refetch, isFetchedAfterMount, fetchStatus } = useStoreDetails()
  useEffect(() => void refetch(), [refetch])

  // There is one after all: CatalogGate, which sees it a render later, opens the page.
  // `paused` is offline: nothing will answer, so go by what is known.
  if (data?.payout || (!isFetchedAfterMount && fetchStatus !== 'paused')) return <PageFallback />
  if (owner) return <Navigate to={paths.payouts} replace />
  return (
    <>
      <PageHeader title={title} />
      <Banner tone="info" title={copy.payout.neededTitle}>
        {copy.payout.neededStaff}
      </Banner>
    </>
  )
}

/**
 * Home: a new owner (no payout, no products) is taken to Payouts once after signing in. Not after a
 * reload, which restores the session: they have been shown it already.
 */
export function PayoutFirst({ children }: { children: ReactNode }) {
  const { role, vendor, signedInHere } = useSession()
  const details = useStoreDetails().data
  const me = useMe().data
  const due = signedInHere && role === 'owner' && vendor && details && !details.payout && me && !me.setup.first_product && !wasPayoutShown(vendor.id)
  return due ? <Navigate to={paths.payouts} replace /> : children
}
