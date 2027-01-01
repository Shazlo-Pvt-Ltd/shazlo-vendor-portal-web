import { Box } from '@mui/material'
import { radius, status, statusBackground, StatusPill } from '@shazlo/ui'
import { Clock } from 'lucide-react'
import type * as M from '../../api/model'
import { ordersCopy as copy } from '../../copy/orders'
import { formatDate, formatTime } from '../../lib/format'
import { orderPillOf } from '../../lib/status'

// "2 Dec 2026, 14:30", in India.
export const formatWhen = (iso: string) => `${formatDate(iso)}, ${formatTime(iso)}`

// A new order the brand has not confirmed in the time it had.
export const isOverdue = (order: Pick<M.OrderSummary, 'status' | 'confirmation_due_at'>, now: number) =>
  order.status === 'placed' && order.confirmation_due_at !== null && Date.parse(order.confirmation_due_at) < now

// A word and an icon, like StatusPill: never colour alone.
export function OverduePill() {
  return (
    <Box
      component="span"
      sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, height: 22, px: 1, borderRadius: `${radius.pill}px`, color: status.error, bgcolor: statusBackground.error, typography: 'caption', lineHeight: 1, whiteSpace: 'nowrap', flexShrink: 0 }}
    >
      <Clock size={12} strokeWidth={2} aria-hidden="true" />
      {copy.overdue}
    </Box>
  )
}

export function OrderPill({ status }: { status: M.OrderStatus }) {
  const pill = orderPillOf(status)
  return <StatusPill status={pill.status} label={pill.label} />
}

// A value this build does not know is shown as it was sent.
const wordOf = (words: Record<string, string>, value: string) => (Object.hasOwn(words, value) ? words[value]! : value)
export const methodOf = (method: string) => wordOf(copy.method, method)
export const paymentOf = (payment: string) => wordOf(copy.payment, payment)
