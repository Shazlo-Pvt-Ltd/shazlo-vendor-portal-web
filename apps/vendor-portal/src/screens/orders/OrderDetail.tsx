import { Box, Button, Skeleton, Stack, Typography } from '@mui/material'
import { Banner, emphasis, EmptyState, neutral, PageHeader, SectionCard } from '@shazlo/ui'
import { Phone } from 'lucide-react'
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { Link as RouterLink, useParams } from 'react-router'
import { ApiError } from '../../api/errors'
import type { OrderAction, OrderDetail as Order } from '../../api/model'
import { useOrder, useOrderAction, useOrderActionPending, useOrderHistory, useRefreshOrder } from '../../api/queries'
import { useCrumb } from '../../app/crumbs'
import { paths } from '../../app/paths'
import { ProductThumb } from '../../components/ProductThumb'
import { ordersCopy, orderStatusWords, paymentLine } from '../../copy/orders'
import { formatBps } from '../../lib/commission'
import { formatINR, formatStamp } from '../../lib/format'
import { useNavMode } from '../../shell/layout'
import { focusHeading } from '../../shell/pageFocus'
import { StickyFooter } from '../../shell/StickyFooter'
import { CancelSheet, ShipSheet, type SheetProblem } from './ActionSheets'
import { ConfirmBy, OrderStatusPill } from './parts'
import { actionFailure, actionsFor, hasShipped, isOrderId, paysSeller, telHref, type Action } from './rules'

const copy = ordersCopy.detail
const touch = { minHeight: 44 } as const
const tabular = { fontVariantNumeric: 'tabular-nums' } as const

// ---- the parts of the page -----------------------------------------------------------------------

function Items({ order }: { order: Order }) {
  return (
    <SectionCard title={copy.items} padded={false}>
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0 }}>
        {order.items.map((item) => (
          <Box component="li" key={item.variant_id} sx={{ display: 'flex', gap: 1.5, px: { xs: 2, sm: 3 }, py: 1.5, borderTop: `1px solid ${neutral.line}` }}>
            <ProductThumb src={item.image_url} size={56} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="body1" sx={{ ...emphasis.semibold, overflowWrap: 'anywhere' }}>
                {item.title}
              </Typography>
              <Typography variant="body2" color="textSecondary" sx={{ overflowWrap: 'anywhere' }}>
                {[item.size && copy.size(item.size), item.color, copy.quantity(item.quantity)].filter(Boolean).join(' · ')}
              </Typography>
              <Typography variant="body1" sx={tabular}>
                {copy.each(formatINR(item.unit_price_paise))}
              </Typography>
            </Box>
          </Box>
        ))}
      </Box>
    </SectionCard>
  )
}

function Line({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 2 }}>
      <Typography component="dt" variant="body1" sx={strong ? emphasis.semibold : undefined}>
        {label}
      </Typography>
      <Typography component="dd" variant="body1" sx={{ ...tabular, m: 0, textAlign: 'right', minWidth: 0, overflowWrap: 'anywhere', ...(strong && emphasis.semibold) }}>
        {value}
      </Typography>
    </Box>
  )
}

// Every figure is the server's: nothing here is added up again.
function Money({ order }: { order: Order }) {
  return (
    <SectionCard title={copy.money}>
      <Stack component="dl" spacing={0.75} sx={{ m: 0 }}>
        <Line label={copy.subtotal} value={formatINR(order.subtotal_paise)} />
        <Line label={copy.deliveryFee} value={formatINR(order.delivery_fee_paise)} />
        <Line label={copy.total} value={formatINR(order.total_paise)} />
        {paysSeller(order.status) && <Line label={copy.commission(formatBps(order.commission_bps))} value={formatINR(order.commission_paise)} />}
        {paysSeller(order.status) && <Line label={copy.receive} value={formatINR(order.vendor_net_paise)} strong />}
        <Line label={copy.payment} value={paymentLine(order.payment_method, order.payment_status)} />
      </Stack>
    </SectionCard>
  )
}

// The phone number is shown only when the server sends it (never before the order is confirmed).
function PhoneLine({ order }: { order: Order }) {
  if (order.customer_phone) {
    const href = telHref(order.customer_phone)
    if (!href) return <Typography variant="body1">{order.customer_phone}</Typography>
    return (
      <Button variant="outlined" href={href} startIcon={<Phone size={18} strokeWidth={1.75} aria-hidden="true" />} sx={{ ...touch, mt: 1.5 }}>
        {copy.call(order.customer_phone)}
      </Button>
    )
  }
  const later = order.status === 'placed' ? copy.phoneLater : order.awaiting_update && order.status === 'confirmed' ? copy.phoneComing : null
  return later ? (
    <Typography variant="body2" color="textSecondary" sx={{ mt: 1 }}>
      {later}
    </Typography>
  ) : null
}

function Customer({ order }: { order: Order }) {
  const { customer_name: name, address } = order
  return (
    <SectionCard title={copy.customer}>
      {!name && !address ? (
        <Typography variant="body1">{copy.gone}</Typography>
      ) : (
        <>
          <Typography variant="body1" sx={{ ...emphasis.semibold, overflowWrap: 'anywhere' }}>
            {name ?? copy.gone}
          </Typography>
          {address && (
            <Typography variant="body1" component="address" sx={{ fontStyle: 'normal', overflowWrap: 'anywhere' }}>
              {[address.line1, address.line2, address.landmark, [address.city, address.state, address.pincode].filter(Boolean).join(', ')]
                .filter(Boolean)
                .map((line, i) => (
                  <Box component="span" key={i} sx={{ display: 'block' }}>
                    {line}
                  </Box>
                ))}
            </Typography>
          )}
          <PhoneLine order={order} />
        </>
      )}
    </SectionCard>
  )
}

// The courier and tracking number, once the order has left the seller. Both are optional.
function Delivery({ order }: { order: Order }) {
  const { courier_name: courier, tracking_ref: tracking } = order
  if (!hasShipped(order.status) || (!courier && !tracking)) return null
  return (
    <SectionCard title={copy.delivery}>
      <Stack component="dl" spacing={0.75} sx={{ m: 0 }}>
        {courier && <Line label={copy.courier} value={courier} />}
        {tracking && <Line label={copy.tracking} value={tracking} />}
      </Stack>
    </SectionCard>
  )
}

function History({ id }: { id: string }) {
  const history = useOrderHistory(id)
  return (
    <SectionCard title={copy.history}>
      {history.data ? (
        history.data.length === 0 ? (
          <Typography variant="body1">{copy.historyEmpty}</Typography>
        ) : (
          <Stack component="ol" spacing={1.5} sx={{ listStyle: 'none', m: 0, p: 0 }}>
            {history.data.map((entry, i) => (
              <li key={i}>
                <Typography variant="body1" sx={emphasis.semibold}>
                  {orderStatusWords[entry.status]}
                </Typography>
                {entry.at && (
                  <Typography variant="body2" color="textSecondary">
                    <time dateTime={entry.at}>{formatStamp(entry.at)}</time>
                  </Typography>
                )}
                {entry.reason && (
                  <Typography variant="body2" sx={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
                    {copy.reason(entry.reason)}
                  </Typography>
                )}
              </li>
            ))}
          </Stack>
        )
      ) : history.isError ? (
        <Banner
          tone="error"
          title={copy.historyError}
          action={
            <Button variant="outlined" size="small" onClick={() => void history.refetch()} disabled={history.isFetching} sx={touch}>
              {copy.error.retry}
            </Button>
          }
        />
      ) : (
        <Skeleton variant="rounded" height={72} role="status" aria-label={copy.loading} aria-busy="true" />
      )}
    </SectionCard>
  )
}

// ---- the actions ---------------------------------------------------------------------------------

type Outcome = { kind: 'done'; message: string } | { kind: 'refused'; message: string } | { kind: 'unanswered'; refreshFailed?: boolean }
type SheetName = 'ship' | 'cancel'

function useActions(id: string) {
  const act = useOrderAction(id)
  const refresh = useRefreshOrder(id)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [sheet, setSheet] = useState<SheetName | null>(null)
  const [problem, setProblem] = useState<SheetProblem | null>(null)
  const [sending, setSending] = useState<OrderAction['action'] | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const pending = useOrderActionPending(id)
  // A double click or a held Enter must not ask twice.
  const busy = useRef(false)

  const send = async (input: OrderAction) => {
    if (busy.current) return
    busy.current = true
    setSending(input.action)
    setOutcome(null)
    setProblem(null)
    try {
      const answer = await act.mutateAsync(input)
      setSheet(null)
      setOutcome({ kind: 'done', message: ordersCopy.outcome.done[answer.status] })
    } catch (error) {
      const failure = actionFailure(error)
      if (failure.kind === 'retry') {
        // Nothing changed: the sheet stays with what was typed. Without a sheet, say it on the page.
        if (input.action === 'confirm') setOutcome({ kind: 'refused', message: failure.message })
        else setProblem(failure)
      } else {
        setSheet(null)
        setOutcome(failure)
        if (failure.kind === 'refused') refresh().catch(() => {})
      }
    } finally {
      busy.current = false
      setSending(null)
    }
  }

  const check = async () => {
    setRefreshing(true)
    try {
      await refresh()
      setOutcome(null)
      return true
    } catch {
      // A new value, so the notice takes the focus the disabled button lost.
      setOutcome({ kind: 'unanswered', refreshFailed: true })
      return false
    } finally {
      setRefreshing(false)
    }
  }

  const open = (name: SheetName) => {
    setOutcome(null)
    setProblem(null)
    setSheet(name)
  }

  return { outcome, sheet, problem, sending, pending, refreshing, send, check, open, close: () => setSheet(null) }
}

type Actions = ReturnType<typeof useActions>

// What happened to the last action. It takes focus, which also brings it into view: the buttons
// that sent it are at the bottom of a phone screen, and may be gone.
function OutcomeBanner({ actions }: { actions: Actions }) {
  const { outcome } = actions
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!outcome) return
    box.current?.focus({ preventScroll: true })
    box.current?.scrollIntoView?.({ block: 'nearest' })
  }, [outcome])
  if (!outcome) return null
  const refreshed = async () => {
    if (!(await actions.check())) return
    // The notice and its button are gone: focus goes back to the top of the page.
    const heading = document.querySelector<HTMLElement>('main h1')
    if (heading) focusHeading(heading)
  }
  return (
    <Box ref={box} tabIndex={-1} sx={{ outline: 'none', scrollMarginTop: '72px' }}>
      {outcome.kind === 'done' ? (
        <Banner tone="success" title={outcome.message} />
      ) : outcome.kind === 'refused' ? (
        <Banner tone="error" title={outcome.message} />
      ) : (
        <Banner tone="warning" title={ordersCopy.outcome.unanswered}>
          {outcome.refreshFailed && <div>{ordersCopy.outcome.refreshFailed}</div>}
          <Button variant="outlined" onClick={() => void refreshed()} disabled={actions.refreshing} sx={{ ...touch, mt: 1.5 }}>
            {ordersCopy.outcome.refresh}
          </Button>
        </Banner>
      )}
    </Box>
  )
}

function ActionButtons({ order, actions, phone }: { order: Order; actions: Actions; phone: boolean }) {
  const words = ordersCopy.actions
  const available = actionsFor(order.status)
  // After an answer that never came, nothing more is sent until the order has been read again.
  const blocked = actions.sending !== null || actions.pending || actions.outcome?.kind === 'unanswered'
  const press = (action: Action) => (event: MouseEvent) => {
    // The second click of a double click lands on whatever button took this one's place.
    if (event.detail > 1) return
    if (action === 'confirm') void actions.send({ action })
    else actions.open(action)
  }
  // The main button last, where the thumb and the eye end up.
  const buttons = [...available].reverse().map((action) => (
    <Button key={action} variant={action === available[0] ? 'contained' : 'outlined'} disabled={blocked} onClick={press(action)} sx={phone ? undefined : touch}>
      {action === 'confirm' && actions.sending === 'confirm' ? words.confirming : words[action]}
    </Button>
  ))
  return <>{buttons}</>
}

// ---- the page ------------------------------------------------------------------------------------

function NotFoundOrder() {
  return (
    <EmptyState
      level={1}
      illustration="box"
      title={copy.notFound.title}
      body={copy.notFound.body}
      action={
        <Button variant="outlined" component={RouterLink} to={paths.orders} sx={touch}>
          {copy.notFound.back}
        </Button>
      }
    />
  )
}

// Another seller's order, a wrong address and an id that is no id all read the same.
const isGone = (error: unknown) => error instanceof ApiError && (error.status === 404 || error.status === 422)

function Detail({ id }: { id: string }) {
  const query = useOrder(id)
  const actions = useActions(id)
  const mode = useNavMode()
  const order = query.data
  useCrumb(order?.number)

  if (isGone(query.error)) return <NotFoundOrder />

  if (!order) {
    return (
      <>
        <PageHeader title={ordersCopy.title} />
        {query.isError ? (
          <Banner
            tone="error"
            title={copy.error.title}
            action={
              <Button variant="outlined" size="small" onClick={() => void query.refetch()} disabled={query.isFetching} sx={touch}>
                {copy.error.retry}
              </Button>
            }
          >
            {query.error.message}
          </Banner>
        ) : (
          <Stack spacing={2} role="status" aria-label={copy.loading} aria-busy="true">
            <Skeleton variant="rounded" height={120} />
            <Skeleton variant="rounded" height={200} />
          </Stack>
        )}
      </>
    )
  }

  const phone = mode === 'phone'
  const hasActions = actionsFor(order.status).length > 0
  const words = ordersCopy
  const buttons = <ActionButtons order={order} actions={actions} phone={phone} />
  const desktop = mode === 'desktop'
  const columns = desktop ? 'minmax(0, 3fr) minmax(0, 2fr)' : 'minmax(0, 1fr)'
  const column = (children: ReactNode) => (
    <Stack spacing={2} sx={{ minWidth: 0 }}>
      {children}
    </Stack>
  )
  // Kept open only while the order still takes that action.
  const stillOpen = (name: SheetName) => actions.sheet === name && actionsFor(order.status).includes(name)
  const sheet = { sending: actions.sending !== null, problem: actions.problem, keepFocus: actions.outcome !== null, onClose: actions.close }

  return (
    <>
      <PageHeader
        title={words.order(order.number)}
        status={<OrderStatusPill status={order.status} />}
        subtitle={
          <Box>
            <div>{words.placed(formatStamp(order.placed_at))}</div>
            <ConfirmBy order={order} />
          </Box>
        }
        actions={!phone && hasActions ? buttons : undefined}
      />
      <Stack spacing={2}>
        <OutcomeBanner actions={actions} />
        {(order.status === 'return_requested' && <Banner tone="info" title={words.detail.returnNote} />) || null}
        {order.status === 'cancelled' && order.cancel_reason && (
          <Typography variant="body1" sx={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
            {copy.reason(order.cancel_reason)}
          </Typography>
        )}
        <Box sx={{ display: 'grid', gridTemplateColumns: columns, gap: 2, alignItems: 'start' }}>
          {/* In one column the history, the least urgent part, comes last. */}
          {column(
            <>
              <Items order={order} />
              {desktop && <History id={id} />}
            </>,
          )}
          {column(
            <>
              <Customer order={order} />
              <Delivery order={order} />
              <Money order={order} />
              {!desktop && <History id={id} />}
            </>,
          )}
        </Box>
      </Stack>
      {phone && hasActions && <StickyFooter label={ordersCopy.actions.label}>{buttons}</StickyFooter>}
      <ShipSheet {...sheet} open={stillOpen('ship')} onSubmit={(body) => void actions.send({ action: 'ship', body })} />
      <CancelSheet {...sheet} open={stillOpen('cancel')} number={order.number} onSubmit={(body) => void actions.send({ action: 'cancel', body })} />
    </>
  )
}

export default function OrderDetail() {
  const { id = '' } = useParams()
  // A new order starts with nothing said or typed about the last one.
  return isOrderId(id) ? <Detail key={id} id={id} /> : <NotFoundOrder />
}
