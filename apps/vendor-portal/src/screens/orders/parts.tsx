import { Box, Typography } from '@mui/material'
import type { PillStatus } from '@shazlo/ui'
import { Clock, TriangleAlert } from 'lucide-react'
import type { OrderStatus } from '../../api/model'
import { StatusPill } from '../../components/StatusPill'
import { ordersCopy as copy, orderStatusWords } from '../../copy/orders'
import { formatDue } from '../../lib/format'
import { isOverdue } from './rules'

// The shared pill's colours and icons; the words are the order's own.
const LOOK: Record<OrderStatus, PillStatus> = {
  placed: 'pending',
  confirmed: 'editInReview',
  shipped: 'publishing',
  delivered: 'live',
  cancelled: 'suspended',
  return_requested: 'sentBack',
  returned: 'archived',
  refunded: 'archived',
}

export function OrderStatusPill({ status }: { status: OrderStatus }) {
  return <StatusPill status={LOOK[status]} label={orderStatusWords[status]} />
}

/** "Confirm by today, 18:00" or "Overdue", on a new order only. A word and an icon, not colour alone. */
export function ConfirmBy({ order }: { order: { status: OrderStatus; confirmation_due_at: string | null } }) {
  if (order.status !== 'placed' || order.confirmation_due_at === null) return null
  const overdue = isOverdue(order)
  const Icon = overdue ? TriangleAlert : Clock
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
      <Box component="span" sx={{ display: 'inline-flex', color: overdue ? 'error.main' : 'text.secondary' }}>
        <Icon size={14} strokeWidth={2} aria-hidden="true" />
      </Box>
      <Typography component="span" variant="body2" color={overdue ? 'error' : 'textSecondary'}>
        {overdue ? copy.overdue : copy.confirmBy(formatDue(order.confirmation_due_at))}
      </Typography>
    </Box>
  )
}
