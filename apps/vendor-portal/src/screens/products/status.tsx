import { Typography } from '@mui/material'
import type { Schemas } from '../../api/model'
import { productsCopy } from '../../copy/products'
import { approvedWord } from '../../copy/status'
import { useHeld } from '../../session/AuthProvider'

type HasStatus = Pick<Schemas['ProductSummary'], 'status' | 'edit_in_review'>

// A product's status in plain words (spec §8: calm, no colour): "Live", "In review", "Needs
// changes", "Draft", "Archived", and "Live · Changes in review" while an edit waits. "Live" is
// "Approved" while the seller's account waits for approval (`held`).
export function statusWords(p: HasStatus, held: boolean): string {
  const word = p.status === 'approved' ? approvedWord(held) : productsCopy.statuses[p.status]
  return p.edit_in_review && p.status === 'approved' ? `${word} · ${productsCopy.changesInReview}` : word
}

export function ProductStatus({ product, variant = 'body2' }: { product: HasStatus; variant?: 'body1' | 'body2' }) {
  const held = useHeld()
  return (
    <Typography component="span" variant={variant} color="textSecondary" data-status={product.status}>
      {statusWords(product, held)}
    </Typography>
  )
}
