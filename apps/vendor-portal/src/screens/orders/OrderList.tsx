import { Box, Button, Card, CardActionArea, LinearProgress, Link, Skeleton, Stack, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, Typography, useMediaQuery } from '@mui/material'
import { type Theme } from '@mui/material/styles'
import { Banner, brand, emphasis, EmptyState, neutral, PageHeader, roomToPress } from '@shazlo/ui'
import { useCallback, useEffect, type MouseEvent } from 'react'
import { Link as RouterLink, useSearchParams } from 'react-router'
import type { OrderSummary } from '../../api/model'
import { ORDER_MAX_PAGE, ORDER_PAGE_SIZE, useNewOrders, useOrders } from '../../api/queries'
import { paths } from '../../app/paths'
import { ordersCopy as copy, paymentLine, type OrderTab } from '../../copy/orders'
import { formatCount, formatINR, formatStamp } from '../../lib/format'
import { ConfirmBy, OrderStatusPill } from './parts'
import { paysSeller } from './rules'

const tabular = { fontVariantNumeric: 'tabular-nums' } as const

// The tab and the page are in the address, so back, reload and shared links keep them. Anything a
// hand-edited link says that the list does not know is ignored.
function useListAddress() {
  const [search, setSearch] = useSearchParams()
  const tab = copy.tabs.find((t) => t.key === search.get('tab')) ?? copy.tabs[0]
  const asked = Number(search.get('page'))
  const page = Number.isInteger(asked) && asked > 1 && asked <= ORDER_MAX_PAGE ? asked : 1
  const go = useCallback(
    (key: OrderTab, next = 1, { replace = false }: { replace?: boolean } = {}) =>
      setSearch(
        (current) => {
          const params = new URLSearchParams(current)
          if (key === copy.tabs[0].key) params.delete('tab')
          else params.set('tab', key)
          if (next <= 1) params.delete('page')
          else params.set('page', String(next))
          return params
        },
        { replace },
      ),
    [setSearch],
  )
  return { tab, page, go }
}

function Cards({ orders }: { orders: OrderSummary[] }) {
  return (
    <Box component="ul" role="list" aria-label={copy.listLabel} sx={{ listStyle: 'none', p: 0, m: 0, display: 'grid', gap: 1.5 }}>
      {orders.map((order) => (
        <Box component="li" key={order.id} sx={{ minWidth: 0 }}>
          <Card>
            <CardActionArea component={RouterLink} to={paths.order(order.id)} sx={{ display: 'block', p: 2 }}>
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
                <Typography variant="body1" sx={{ ...emphasis.semibold, color: neutral.ink, overflowWrap: 'anywhere', minWidth: 0 }}>
                  {copy.order(order.number)}
                </Typography>
                <OrderStatusPill status={order.status} />
              </Stack>
              <Typography variant="body2" color="textSecondary" component="div">
                {copy.placed(formatStamp(order.placed_at))}
              </Typography>
              <Stack direction="row" useFlexGap sx={{ flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 2, mt: 1 }}>
                <Typography variant="body1" sx={tabular}>
                  {copy.total(formatINR(order.total_paise))}
                </Typography>
                {paysSeller(order.status) && (
                  <Typography variant="body1" sx={tabular}>
                    {copy.receive(formatINR(order.vendor_net_paise))}
                  </Typography>
                )}
              </Stack>
              <Typography variant="body2" color="textSecondary" component="div" sx={{ mt: 0.5 }}>
                {paymentLine(order.payment_method, order.payment_status)}
              </Typography>
              <Box sx={{ mt: 0.5 }}>
                <ConfirmBy order={order} />
              </Box>
            </CardActionArea>
          </Card>
        </Box>
      ))}
    </Box>
  )
}

function OrderTable({ orders }: { orders: OrderSummary[] }) {
  const c = copy.columns
  return (
    <TableContainer>
      <Table aria-label={copy.listLabel} sx={{ '& td, & th': { borderColor: neutral.line, px: 1.5 } }}>
        <TableHead>
          <TableRow>
            <TableCell>{c.order}</TableCell>
            <TableCell>{c.placed}</TableCell>
            <TableCell align="right">{c.total}</TableCell>
            <TableCell align="right">{c.receive}</TableCell>
            <TableCell>{c.payment}</TableCell>
            <TableCell>{c.status}</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {orders.map((order) => (
            <TableRow key={order.id} sx={{ height: 56 }}>
              <TableCell>
                <Link component={RouterLink} to={paths.order(order.id)} underline="hover" sx={{ ...emphasis.semibold, color: neutral.ink, overflowWrap: 'anywhere', ...roomToPress }}>
                  {order.number}
                </Link>
              </TableCell>
              <TableCell sx={{ whiteSpace: 'nowrap' }}>{formatStamp(order.placed_at)}</TableCell>
              <TableCell align="right" sx={tabular}>
                {formatINR(order.total_paise)}
              </TableCell>
              <TableCell align="right" sx={tabular}>
                {formatINR(paysSeller(order.status) ? order.vendor_net_paise : null)}
              </TableCell>
              <TableCell>{paymentLine(order.payment_method, order.payment_status)}</TableCell>
              <TableCell>
                <OrderStatusPill status={order.status} />
                <Box sx={{ mt: 0.5, whiteSpace: 'nowrap' }}>
                  <ConfirmBy order={order} />
                </Box>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  )
}

function Loading() {
  return (
    <Stack spacing={1.5} role="status" aria-label={copy.loading} aria-busy="true">
      {Array.from({ length: 4 }, (_, i) => (
        <Skeleton key={i} variant="rounded" height={96} />
      ))}
    </Stack>
  )
}

function Pagination({ page, shown, total, onPage }: { page: number; shown: number; total: number; onPage: (page: number) => void }) {
  const from = total === 0 ? 0 : (page - 1) * ORDER_PAGE_SIZE + 1
  // While the next page loads, `shown` is still the last page's.
  const to = Math.min((page - 1) * ORDER_PAGE_SIZE + shown, total)
  const button = { minHeight: { xs: 44, md: 32 } }
  // The second click of a double click would skip a page.
  const move = (next: number) => (event: MouseEvent) => {
    if (event.detail <= 1) onPage(next)
  }
  return (
    <Stack component="nav" aria-label={copy.pagination.label} direction="row" spacing={1.5} sx={{ alignItems: 'center', justifyContent: 'space-between', px: { xs: 0, md: 2 }, py: 1.5, borderTop: { md: `1px solid ${neutral.line}` } }}>
      <Typography variant="body2" color="textSecondary" role="status" sx={tabular}>
        {copy.pagination.showing(from, to, total)}
      </Typography>
      <Stack direction="row" spacing={1}>
        <Button variant="outlined" size="small" disabled={page <= 1} onClick={move(page - 1)} sx={button}>
          {copy.pagination.previous}
        </Button>
        <Button variant="outlined" size="small" disabled={to >= total} onClick={move(page + 1)} sx={button}>
          {copy.pagination.next}
        </Button>
      </Stack>
    </Stack>
  )
}

// Orders, by status (docs/decisions/orders-and-payouts.md). Newest first, as vendor-api sends them.
export default function OrderList() {
  const desktop = useMediaQuery((t: Theme) => t.breakpoints.up('md'))
  const { tab, page, go } = useListAddress()
  const query = useOrders(tab.status, page)
  const waiting = useNewOrders().data?.count
  const { data } = query

  // A page that no longer exists (a link past the end, or its last order moved on): the last one.
  const lastPage = data ? Math.max(1, Math.ceil(data.total / ORDER_PAGE_SIZE)) : 1
  const stranded = data !== undefined && !query.isPlaceholderData && data.items.length === 0 && data.total > 0 && page > lastPage
  useEffect(() => {
    if (stranded) go(tab.key, lastPage, { replace: true })
  }, [stranded, lastPage, tab.key, go])

  let body
  if (!data) {
    body = query.isError ? null : <Loading />
  } else if (data.items.length === 0 && data.total > 0) {
    body = (
      <EmptyState
        illustration="box"
        title={copy.empty.pastEnd}
        action={
          <Button variant="outlined" onClick={() => go(tab.key)}>
            {copy.empty.firstPage}
          </Button>
        }
      />
    )
  } else if (data.items.length === 0) {
    const empty = copy.empty[tab.key]
    body = (
      <EmptyState
        illustration="box"
        title={empty.title}
        body={empty.body}
        action={
          tab.key === 'all' ? undefined : (
            <Button variant="outlined" onClick={() => go('all')} sx={{ minHeight: 44 }}>
              {copy.empty.showAll}
            </Button>
          )
        }
      />
    )
  } else {
    const footer = <Pagination page={page} shown={data.items.length} total={data.total} onPage={(next) => go(tab.key, next)} />
    const progress = <Box sx={{ height: 2 }}>{query.isPlaceholderData && <LinearProgress aria-label={copy.updating} sx={{ height: 2 }} />}</Box>
    body = desktop ? (
      <Card>
        {progress}
        <OrderTable orders={data.items} />
        {footer}
      </Card>
    ) : (
      <Box>
        {progress}
        <Cards orders={data.items} />
        {footer}
      </Box>
    )
  }

  return (
    <>
      <PageHeader title={copy.title} />
      <Stack spacing={2}>
        {query.isError && (
          <Banner
            tone="error"
            title={copy.error.title}
            action={
              <Button variant="outlined" size="small" onClick={() => void query.refetch()} disabled={query.isFetching} sx={{ minHeight: 44 }}>
                {copy.error.retry}
              </Button>
            }
          >
            {query.error.message}
          </Banner>
        )}
        <Tabs
          value={tab.key}
          onChange={(_, key: OrderTab) => go(key)}
          variant="scrollable"
          scrollButtons="auto"
          aria-label={copy.tabsLabel}
          textColor="inherit"
          sx={{ borderBottom: `1px solid ${neutral.line}`, minHeight: 44, '& .MuiTabs-indicator': { bgcolor: brand.brown } }}
        >
          {copy.tabs.map((t) => (
            <Tab
              key={t.key}
              value={t.key}
              sx={{ minHeight: 44, minWidth: 0, px: 2, color: 'text.secondary', '&.Mui-selected': { color: neutral.ink } }}
              label={
                <span>
                  {t.label}
                  {t.key === 'new' && waiting ? (
                    <>
                      {' '}
                      <Box component="span" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums', ml: 0.25 }}>
                        {formatCount(waiting)}
                      </Box>
                    </>
                  ) : null}
                </span>
              }
            />
          ))}
        </Tabs>
        {body}
      </Stack>
    </>
  )
}
