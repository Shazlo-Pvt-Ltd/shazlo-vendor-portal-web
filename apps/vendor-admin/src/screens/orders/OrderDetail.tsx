import { Box, Button, Card, Link, Skeleton, Stack, Typography } from '@mui/material'
import { Banner, emphasis, EmptyState, neutral, PageHeader, SectionCard } from '@shazlo/ui'
import { ArrowLeft, History, Package, ReceiptIndianRupee, Store, Truck } from 'lucide-react'
import { useRef, useState, type ReactNode } from 'react'
import { Link as RouterLink, useParams } from 'react-router'
import { ApiError } from '../../api/http'
import { useOrder, useOrderHistory } from '../../api/queries'
import type * as M from '../../api/model'
import { modulePaths } from '../../app/routes'
import { CardTitle } from '../../components/CardTitle'
import { onePress } from '../../components/press'
import { ProductThumb } from '../../components/ProductThumb'
import { ordersCopy } from '../../copy/orders'
import { formatRate } from '../../lib/commission'
import { formatINR } from '../../lib/format'
import { phoneFullWidth } from '../../lib/responsive'
import { orderPillOf } from '../../lib/status'
import { useModuleTitle, useRuntime } from '../../runtime/runtime'
import { OrderDialog, type Done, type OrderDialogKind } from './dialogs'
import { formatWhen, isOverdue, methodOf, OrderPill, OverduePill, paymentOf } from './parts'

const copy = ordersCopy.detail
const tabular = { fontVariantNumeric: 'lining-nums tabular-nums' } as const

// A refund starts only from these, once the money was received (vendor-api checks it too).
const REFUNDABLE: readonly M.OrderStatus[] = ['delivered', 'returned', 'cancelled']

type Action = { kind: OrderDialogKind; label: string }

// How far the money has got, as vendor-api's copy ranks it: it only moves forward.
const PAID_SO_FAR: Record<M.Order['payment_status'], number> = { pending: 0, failed: 1, paid: 2, refunded: 3 }

// Whether Core's answer to an action says more than the copy does yet. A payment does not have to
// move the order's version, so it is compared by itself.
const newerStatus = (answer: M.OrderState, order: M.Order) => answer.version > order.version
const newerPayment = (answer: M.OrderState, order: M.Order) => PAID_SO_FAR[answer.payment_status] > PAID_SO_FAR[order.payment_status]

// What this order allows an admin to do, the next step first. Core has the final say. `copied` is
// the payment status vendor-api's copy holds: a refund is offered once the copy shows the money,
// because vendor-api refuses it before.
export function actionsFor(order: M.Order, copied: M.Order['payment_status'] = order.payment_status): Action[] {
  const words = ordersCopy.actions
  const actions: Action[] = []
  const { status, payment_status: payment, refund, collection } = order
  if (status === 'shipped') actions.push({ kind: 'deliver', label: words.deliver })
  if (status === 'confirmed' || status === 'shipped') actions.push({ kind: 'courier', label: words.courier })
  if (status === 'placed' || status === 'confirmed') actions.push({ kind: 'cancel', label: words.cancel })
  if (collection?.state === 'unconfirmed' && collection.idempotency_key && payment === 'pending') actions.push({ kind: 'collected', label: words.retryCollected })
  else if (!collection && status === 'delivered' && payment === 'pending' && order.payment_method !== 'online') actions.push({ kind: 'collected', label: words.collected })
  // Without its key (recorded before vendor-api kept it) it cannot be sent again as it was.
  if (refund?.state === 'unconfirmed' && refund.idempotency_key && payment !== 'refunded') actions.push({ kind: 'refund', label: words.retryRefund })
  else if (!refund && payment === 'paid' && copied === 'paid' && REFUNDABLE.includes(status)) actions.push({ kind: 'refund', label: words.refund })
  return actions
}

function BackLink() {
  return (
    <Link component={RouterLink} to={modulePaths.orders} underline="hover" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, mb: 1.5, color: neutral.inkSecondary, typography: 'body2', minHeight: { xs: 44, md: 0 }, '@media (pointer: coarse)': { minHeight: 44 } }}>
      <ArrowLeft size={18} strokeWidth={1.75} aria-hidden="true" />
      {copy.back}
    </Link>
  )
}

// A label and its value on one line; the value wraps under a long label rather than off the card.
function Line({ term, strong = false, children }: { term: string; strong?: boolean; children: ReactNode }) {
  return (
    <Box sx={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 2 }}>
      <Typography component="dt" variant="body2" color={strong ? 'textPrimary' : 'textSecondary'} sx={strong ? emphasis.semibold : undefined}>
        {term}
      </Typography>
      <Typography component="dd" variant="body2" sx={{ m: 0, ml: 'auto', textAlign: 'right', overflowWrap: 'anywhere', ...tabular, ...(strong ? emphasis.semibold : null) }}>
        {children}
      </Typography>
    </Box>
  )
}

const Lines = ({ children }: { children: ReactNode }) => (
  <Stack component="dl" spacing={1} sx={{ m: 0 }}>
    {children}
  </Stack>
)

function Items({ items }: { items: M.Order['items'] }) {
  return (
    <SectionCard title={<CardTitle icon={Package}>{copy.items}</CardTitle>}>
      <Stack component="ul" spacing={2} sx={{ listStyle: 'none', m: 0, p: 0 }}>
        {items.map((item, index) => (
          <Stack component="li" direction="row" spacing={1.5} key={index} sx={{ alignItems: 'flex-start' }}>
            <ProductThumb src={item.image_url} size={48} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="body1" sx={{ overflowWrap: 'anywhere' }}>
                {item.title}
              </Typography>
              <Typography variant="body2" color="textSecondary" sx={{ overflowWrap: 'anywhere' }}>
                {[item.size && copy.size(item.size), item.color, copy.quantity(item.quantity)].filter(Boolean).join(' · ')}
              </Typography>
            </Box>
            <Typography variant="body1" sx={{ ...tabular, whiteSpace: 'nowrap' }}>
              {formatINR(item.unit_price_paise * item.quantity)}
            </Typography>
          </Stack>
        ))}
      </Stack>
    </SectionCard>
  )
}

// The figures Core recorded, as it recorded them: nothing is worked out here.
function Money({ order }: { order: M.Order }) {
  // What was recorded as collected, once Core took it or the money shows as received.
  const { collection, payment_status: payment } = order
  const collected = collection && (collection.state === 'accepted' || payment === 'paid' || payment === 'refunded') ? collection : null
  return (
    <SectionCard title={<CardTitle icon={ReceiptIndianRupee}>{copy.money}</CardTitle>}>
      <Lines>
        <Line term={copy.subtotal}>{formatINR(order.subtotal_paise)}</Line>
        <Line term={copy.delivery}>{formatINR(order.delivery_fee_paise)}</Line>
        <Line term={copy.total} strong>
          {formatINR(order.total_paise)}
        </Line>
        <Line term={copy.commission(formatRate(order.commission_bps))}>{formatINR(order.commission_paise)}</Line>
        <Line term={copy.vendorReceives}>{formatINR(order.vendor_net_paise)}</Line>
        <Line term={copy.paymentMethod}>{methodOf(order.payment_method)}</Line>
        <Line term={copy.paymentStatus}>{paymentOf(order.payment_status)}</Line>
        {collected && <Line term={copy.collected}>{formatINR(collected.amount_paise)}</Line>}
        {collected && <Line term={copy.reference}>{collected.reference}</Line>}
      </Lines>
    </SectionCard>
  )
}

function Vendor({ order }: { order: M.Order }) {
  return (
    <SectionCard title={<CardTitle icon={Store}>{copy.vendor}</CardTitle>}>
      <Link component={RouterLink} to={modulePaths.vendor(order.vendor_id)} variant="body1" sx={{ display: 'inline-flex', alignItems: 'center', overflowWrap: 'anywhere', minHeight: { xs: 44, md: 0 }, '@media (pointer: coarse)': { minHeight: 44 } }}>
        {order.vendor_name}
      </Link>
    </SectionCard>
  )
}

function Courier({ order }: { order: M.Order }) {
  return (
    <SectionCard title={<CardTitle icon={Truck}>{copy.courier}</CardTitle>}>
      {order.courier_name || order.tracking_ref ? (
        <Lines>
          {order.courier_name && <Line term={copy.courierName}>{order.courier_name}</Line>}
          {order.tracking_ref && <Line term={copy.tracking}>{order.tracking_ref}</Line>}
        </Lines>
      ) : (
        <Typography variant="body2" color="textSecondary">
          {copy.courierText}
        </Typography>
      )}
    </SectionCard>
  )
}

function Timeline({ id }: { id: string }) {
  const history = useOrderHistory(id)
  let content
  if (history.data) {
    content =
      history.data.length === 0 ? (
        <Typography variant="body2" color="textSecondary">
          {copy.historyText}
        </Typography>
      ) : (
        <Stack component="ol" spacing={1.5} sx={{ listStyle: 'none', m: 0, p: 0 }}>
          {history.data.map((entry, index) => (
            <Box component="li" key={index}>
              <Typography variant="body2" sx={emphasis.semibold}>
                {orderPillOf(entry.status).label}
              </Typography>
              <Typography variant="caption" component="div" color="textSecondary">
                {entry.at ? formatWhen(entry.at) : copy.noTime}
              </Typography>
              {entry.reason && (
                <Typography variant="body2" component="div" color="textSecondary" sx={{ overflowWrap: 'anywhere', whiteSpace: 'pre-line' }}>
                  {entry.reason}
                </Typography>
              )}
            </Box>
          ))}
        </Stack>
      )
  } else if (history.isError) {
    content = (
      <Banner
        tone="error"
        title={copy.historyBanner}
        action={
          <Button variant="outlined" size="small" onClick={() => void history.refetch()} disabled={history.isFetching}>
            {copy.error.retry}
          </Button>
        }
      >
        {history.error.message}
      </Banner>
    )
  } else {
    content = (
      <Box aria-busy="true">
        <Skeleton variant="text" width="60%" />
        <Skeleton variant="text" width="45%" />
      </Box>
    )
  }
  return <SectionCard title={<CardTitle icon={History}>{copy.history}</CardTitle>}>{content}</SectionCard>
}

type Outcome = { tone: 'success'; text: string; body?: string } | { tone: 'error'; text: string }

function outcomeOf(done: Done, order: M.Order): { banner: Outcome; toast: string } {
  const words = ordersCopy.outcome
  const { toast } = ordersCopy
  const n = order.number
  const success = (text: string, message: string, body: string | undefined) => ({ banner: { tone: 'success' as const, text, body }, toast: message })
  switch (done.kind) {
    case 'deliver':
      return success(words.nowBanner(n, ordersCopy.status.delivered), toast.delivered(n), words.text)
    case 'cancel':
      return success(words.nowBanner(n, ordersCopy.status.cancelled), toast.cancelled(n), words.text)
    case 'courier':
      return success(words.courierBanner(n), toast.courier(n), undefined)
    case 'collected':
      return success(words.paidBanner(n, formatINR(done.amount_paise)), toast.collected(n), words.text)
    case 'refund':
      return success(words.refundBanner(n, formatINR(done.amount_paise)), toast.refunded(n), undefined)
  }
}

function OrderView({ order, answered, onAnswered }: { order: M.Order; answered: M.OrderState | null; onAnswered: (state: M.OrderState) => void }) {
  useModuleTitle(order.number)
  const { toast } = useRuntime()
  // "Overdue" is judged once per visit, not on every render.
  const [now] = useState(() => Date.now())
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  // Kept after closing (open: false) so the dialog keeps its words while it fades out. `n` makes
  // each opening a new dialog.
  const [dialog, setDialog] = useState<{ kind: OrderDialogKind; open: boolean; n: number } | null>(null)
  const close = () => setDialog((d) => d && { ...d, open: false })
  const outcomeRef = useRef<HTMLDivElement>(null)
  // Core's answer is shown until the copy has caught up with it.
  const shown = answered
    ? {
        ...order,
        status: newerStatus(answered, order) ? answered.status : order.status,
        payment_status: newerPayment(answered, order) ? answered.payment_status : order.payment_status,
      }
    : order
  const actions = actionsFor(shown, order.payment_status)

  const open = (kind: OrderDialogKind) => {
    setOutcome(null)
    setDialog((d) => ({ kind, open: true, n: (d?.n ?? 0) + 1 }))
  }

  const onDone = (done: Done) => {
    close()
    if (done.state) onAnswered(done.state)
    const result = outcomeOf(done, shown)
    setOutcome(result.banner)
    toast('success', result.toast)
  }
  const onRefused = (message: string) => {
    close()
    setOutcome({ tone: 'error', text: message })
  }
  // The button that opened the dialog may have gone with the action: the keyboard goes to what
  // happened, not to the top of the page.
  const onExited = () => {
    const active = document.activeElement
    if (!active || active === document.body) outcomeRef.current?.focus()
  }

  const buttons =
    actions.length > 0 ? (
      <Box role="group" aria-label={ordersCopy.actionsLabel} sx={{ display: 'flex', flexDirection: { xs: 'column', sm: 'row' }, flexWrap: 'wrap', gap: 1.5, ...phoneFullWidth }}>
        {actions.map((action, index) => (
          <Button key={action.label} variant={index === 0 ? 'contained' : 'outlined'} {...onePress(() => open(action.kind))} sx={{ minHeight: { xs: 44, md: 0 }, ...phoneFullWidth }}>
            {action.label}
          </Button>
        ))}
      </Box>
    ) : undefined

  const pending = shown.refund?.state === 'unconfirmed' && shown.payment_status !== 'refunded' ? shown.refund : null
  const sent = shown.refund?.state === 'accepted' ? shown.refund : null
  const unsettled = shown.collection?.state === 'unconfirmed' && shown.payment_status === 'pending' ? shown.collection : null

  return (
    <>
      <BackLink />
      <PageHeader
        title={shown.number}
        status={
          <>
            <OrderPill status={shown.status} />
            {isOverdue(shown, now) && <OverduePill />}
          </>
        }
        subtitle={`${copy.placed(formatWhen(shown.placed_at))} · ${shown.vendor_name}`}
        actions={buttons}
      />
      <Stack spacing={3}>
        {outcome && (
          <Box ref={outcomeRef} tabIndex={-1} sx={{ outlineOffset: 2 }}>
            <Banner tone={outcome.tone} label={outcome.tone === 'success' ? ordersCopy.outcome.label : undefined} title={outcome.tone === 'error' ? ordersCopy.outcome.failed : outcome.text} onClose={() => setOutcome(null)}>
              {outcome.tone === 'error' ? outcome.text : outcome.body}
            </Banner>
          </Box>
        )}
        {unsettled && <Banner tone="warning" title={(unsettled.idempotency_key ? ordersCopy.paymentUnconfirmed : ordersCopy.paymentUnknown).text(formatINR(unsettled.amount_paise), unsettled.reference)} />}
        {pending && <Banner tone="warning" title={(pending.idempotency_key ? ordersCopy.unconfirmed : ordersCopy.unknown).text(formatINR(pending.amount_paise))}>{pending.reason}</Banner>}
        {sent && <Banner tone="info" title={ordersCopy.refunded[shown.payment_status === 'refunded' ? 'done' : 'text'](formatINR(sent.amount_paise))}>{sent.reason}</Banner>}
        <Box sx={{ display: 'grid', gap: 3, gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 3fr) minmax(0, 2fr)' }, alignItems: 'start' }}>
          <Stack spacing={3} sx={{ minWidth: 0 }}>
            <Items items={shown.items} />
            <Timeline id={shown.id} />
          </Stack>
          <Stack spacing={3} sx={{ minWidth: 0, order: { xs: -1, md: 0 } }}>
            <Money order={shown} />
            <Vendor order={shown} />
            <Courier order={shown} />
          </Stack>
        </Box>
      </Stack>
      {dialog && <OrderDialog key={dialog.n} kind={dialog.kind} open={dialog.open} order={shown} onClose={close} onDone={onDone} onRefused={onRefused} onExited={onExited} />}
    </>
  )
}

function DetailSkeleton() {
  return (
    <Box aria-busy="true">
      <Skeleton variant="text" width={80} sx={{ mb: 1.5 }} />
      <Skeleton variant="text" height={56} sx={{ width: 240, maxWidth: '80%' }} />
      <Skeleton variant="text" sx={{ width: 360, maxWidth: '100%', mb: 4 }} />
      <Stack direction={{ xs: 'column', md: 'row' }} spacing={3}>
        <Skeleton variant="rounded" height={320} sx={{ flex: 3 }} />
        <Skeleton variant="rounded" height={280} sx={{ flex: 2 }} />
      </Stack>
    </Box>
  )
}

function NotFound() {
  useModuleTitle(copy.notFoundTitle)
  return (
    <Card>
      <EmptyState
        level={1}
        illustration="box"
        title={copy.notFound.title}
        body={copy.notFound.body}
        action={
          <Button variant="outlined" component={RouterLink} to={modulePaths.orders}>
            {copy.notFound.back}
          </Button>
        }
      />
    </Card>
  )
}

// One order, and what an admin may do to it. No customer name, phone or address: vendor-api's
// admin routes do not have them.
function OrderPage({ id }: { id: string }) {
  const [answered, setAnswered] = useState<M.OrderState | null>(null)
  const query = useOrder(id, (order) => answered !== null && (newerStatus(answered, order) || newerPayment(answered, order)))
  // The shell sends the module nowhere until its page has a name, so loading and a failure have one too.
  useModuleTitle(query.data ? null : copy.pageTitle)

  if (query.data) return <OrderView order={query.data} answered={answered} onAnswered={setAnswered} />
  const error = query.error
  // An id that is no UUID (a mistyped link) is a 422 on the path, not a 404.
  if (query.isError && error instanceof ApiError && (error.status === 404 || (error.status === 422 && 'order_id' in error.fields))) return <NotFound />
  if (query.isError) {
    return (
      <>
        <BackLink />
        <PageHeader title={copy.pageTitle} />
        <Banner
          tone="error"
          title={copy.error.title}
          action={
            <Button variant="outlined" size="small" onClick={() => void query.refetch()} disabled={query.isFetching}>
              {copy.error.retry}
            </Button>
          }
        >
          {query.error.message}
        </Banner>
      </>
    )
  }
  return <DetailSkeleton />
}

export default function OrderDetail() {
  const { id = '' } = useParams()
  return <OrderPage key={id} id={id} />
}
