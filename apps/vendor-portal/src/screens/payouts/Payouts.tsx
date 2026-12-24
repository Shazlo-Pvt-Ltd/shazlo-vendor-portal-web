import { Banner } from '@shazlo/ui'
import { useEffect, useState } from 'react'
import { useStoreDetails } from '../../api/queries'
import { storeCopy as copy } from '../../copy/store'
import { useSession } from '../../session/AuthProvider'
import { markPayoutShown } from '../../shell/memory'
import { SavedNotice } from '../store/StoreDetails'
import { StoreSectionPage } from '../store/StoreSection'
import type { SavedState } from '../store/StoreSection'

// Payouts (owners only): the bank account or UPI ID sales are paid to, as its own page. The form,
// the checks and the record are Store details › Payouts; only where a save leaves you differs.
export default function Payouts() {
  const details = useStoreDetails().data
  const [saves, setSaves] = useState(0)
  const [saved, setSaved] = useState<SavedState | null>(null)
  const vendorId = useSession().vendor?.id
  // Seen once: Home does not send the owner back here again until they next sign in.
  useEffect(() => {
    if (vendorId) markPayoutShown(vendorId)
  }, [vendorId])

  const notice = saved ? (
    <SavedNotice saved={saved} complete={details?.complete ?? false} onClose={() => setSaved(null)} />
  ) : details && !details.payout ? (
    <Banner tone="info" title={copy.payout.neededTitle}>
      {copy.payout.neededBody}
    </Banner>
  ) : null

  return (
    <StoreSectionPage
      // A fresh form after each save: the typed account number and password are gone.
      key={saves}
      panel={{
        topic: 'payout',
        notice,
        // The last save's notice says nothing about this one.
        onSubmit: () => setSaved(null),
        onSaved: (next) => {
          setSaved(next)
          setSaves((n) => n + 1)
        },
      }}
    />
  )
}
