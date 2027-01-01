import { Box, Button, Card, Typography } from '@mui/material'
import { Banner } from '@shazlo/ui'
import { useId } from 'react'
import { Link as RouterLink } from 'react-router'
import { useNewOrders } from '../../api/queries'
import { paths } from '../../app/paths'
import { ordersCopy } from '../../copy/orders'
import { overviewCopy } from '../../copy/overview'
import { formatDue } from '../../lib/format'
import { isOverdue } from '../orders/rules'

const copy = ordersCopy.home

// Home, above everything, while an order waits to be confirmed. Nothing while there is none.
export function NewOrdersCard() {
  const orders = useNewOrders()
  const id = useId()
  if (orders.isError && !orders.data) {
    return (
      <Banner
        tone="error"
        title={copy.error}
        action={
          <Button variant="outlined" onClick={() => void orders.refetch()} disabled={orders.isFetching} sx={{ minHeight: 44 }}>
            {overviewCopy.retry}
          </Button>
        }
      />
    )
  }
  if (!orders.data?.count) return null
  const { count, next_due_at: due } = orders.data
  return (
    <Card component="section" aria-labelledby={id} sx={{ px: { xs: 2, sm: 3 }, py: 2, display: 'flex', flexDirection: { xs: 'column', sm: 'row' }, alignItems: { sm: 'center' }, justifyContent: 'space-between', gap: 1.5 }}>
      <Box sx={{ minWidth: 0 }}>
        <Typography id={id} variant="h2" component="h2">
          {copy.title(count)}
        </Typography>
        {due && (
          <Typography variant="body1" color="textSecondary" sx={{ mt: 0.5 }}>
            {isOverdue({ status: 'placed', confirmation_due_at: due }) ? copy.overdue : copy.soonest(formatDue(due))}
          </Typography>
        )}
      </Box>
      <Button variant="outlined" component={RouterLink} to={paths.orders} sx={{ minHeight: 44, flexShrink: 0 }}>
        {copy.action}
      </Button>
    </Card>
  )
}
