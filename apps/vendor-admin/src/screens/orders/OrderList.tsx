import { Box, Button, Card, LinearProgress, Link, Skeleton, Stack, Tab, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tabs, Typography } from '@mui/material'
import { Banner, EmptyState, emphasis, neutral, PageHeader } from '@shazlo/ui'
import { tableFeatures, useTable, type ColumnDef } from '@tanstack/react-table'
import { useId, useMemo, useState } from 'react'
import { Link as RouterLink, useNavigate, useSearchParams } from 'react-router'
import { useOrders } from '../../api/queries'
import type * as M from '../../api/model'
import { modulePaths } from '../../app/routes'
import { CardList, ListCard, stretchSx } from '../../components/CardList'
import { onePress } from '../../components/press'
import { linkRowSx, onRowClick, RowChevron } from '../../components/rows'
import { tabSx, tabsSx } from '../../components/tabs'
import { ordersCopy as copy } from '../../copy/orders'
import { srOnly } from '../../lib/a11y'
import { formatINR } from '../../lib/format'
import { scrollingTabs, useCompact } from '../../lib/responsive'
import { useModuleTitle } from '../../runtime/runtime'
import { formatWhen, isOverdue, methodOf, OrderPill, OverduePill, paymentOf } from './parts'

type Order = M.OrderSummary
type TabKey = (typeof copy.tabs)[number]['key']
const isTab = (value: string | null): value is TabKey => copy.tabs.some((tab) => tab.key === value)

const features = tableFeatures({})
const tabular = { fontVariantNumeric: 'tabular-nums' } as const
const SKELETON_ROWS = 6
const layout: Record<string, { align?: 'right'; width?: number }> = { total: { align: 'right' }, open: { align: 'right', width: 48 } }

function OrderLink({ order }: { order: Order }) {
  return (
    <Link component={RouterLink} to={modulePaths.order(order.id)} data-stretch="" underline="none" sx={{ ...stretchSx, ...emphasis.semibold, display: 'block', color: neutral.ink, overflowWrap: 'anywhere' }}>
      {order.number}
    </Link>
  )
}

function Statuses({ order, now }: { order: Order; now: number }) {
  return (
    <Stack direction="row" useFlexGap sx={{ gap: 0.75, flexWrap: 'wrap', alignItems: 'center' }}>
      <OrderPill status={order.status} />
      {isOverdue(order, now) && <OverduePill />}
    </Stack>
  )
}

function OrderTable({ items, fetching, now }: { items: Order[] | undefined; fetching: boolean; now: number }) {
  const navigate = useNavigate()
  const columns = useMemo<ColumnDef<typeof features, Order>[]>(
    () => [
      { id: 'order', header: copy.table.order, cell: ({ row }) => <OrderLink order={row.original} /> },
      {
        id: 'vendor',
        header: copy.table.vendor,
        cell: ({ row }) => (
          <Typography variant="body2" component="span" sx={{ overflowWrap: 'anywhere' }}>
            {row.original.vendor_name}
          </Typography>
        ),
      },
      {
        id: 'placed',
        header: copy.table.placed,
        cell: ({ row }) => (
          <Typography variant="body2" component="span" color="textSecondary">
            {formatWhen(row.original.placed_at)}
          </Typography>
        ),
      },
      { id: 'total', header: copy.table.total, cell: ({ row }) => <Box sx={{ whiteSpace: 'nowrap' }}>{formatINR(row.original.total_paise)}</Box> },
      {
        id: 'payment',
        header: copy.table.payment,
        cell: ({ row }) => (
          <>
            <Typography variant="body2" component="div">
              {methodOf(row.original.payment_method)}
            </Typography>
            <Typography variant="caption" component="div" color="textSecondary">
              {paymentOf(row.original.payment_status)}
            </Typography>
          </>
        ),
      },
      { id: 'status', header: copy.table.status, cell: ({ row }) => <Statuses order={row.original} now={now} /> },
      { id: 'open', header: () => <Box sx={srOnly} />, cell: () => <RowChevron /> },
    ],
    [now],
  )
  const data = useMemo(() => items ?? [], [items])
  const table = useTable({ features, data, columns, getRowId: (row) => row.id })
  const loading = items === undefined

  return (
    <Card sx={{ position: 'relative' }}>
      <Box sx={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, zIndex: 1 }}>{fetching && !loading && <LinearProgress aria-label={copy.updating} sx={{ height: 2 }} />}</Box>
      <TableContainer>
        <Table aria-label={copy.table.label} aria-busy={loading || undefined}>
          <TableHead>
            {table.getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => {
                  const { align, width } = layout[header.column.id] ?? {}
                  const Cell = header.column.id === 'open' ? 'td' : 'th'
                  return (
                    <TableCell key={header.id} component={Cell} align={align} sx={{ width, px: 1.5, typography: 'subtitle2', color: neutral.ink, py: 1, borderColor: neutral.line, whiteSpace: 'nowrap' }}>
                      {header.isPlaceholder ? null : <table.FlexRender header={header} />}
                    </TableCell>
                  )
                })}
              </TableRow>
            ))}
          </TableHead>
          <TableBody>
            {loading
              ? Array.from({ length: SKELETON_ROWS }, (_, i) => (
                  <TableRow key={i} sx={{ height: 56 }}>
                    {columns.map((column) => (
                      <TableCell key={column.id} sx={{ px: 1.5 }}>
                        <Skeleton variant="text" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              : table.getRowModel().rows.map((row) => (
                  <TableRow key={row.id} onClick={onRowClick(() => void navigate(modulePaths.order(row.original.id)))} sx={{ ...linkRowSx, height: 56, '&:last-of-type td': { borderBottom: 0 } }}>
                    {row.getAllCells().map((cell) => {
                      const { align } = layout[cell.column.id] ?? {}
                      return (
                        <TableCell key={cell.id} align={align} sx={{ px: 1.5, py: 1, borderColor: neutral.line, ...(align === 'right' ? tabular : null) }}>
                          <table.FlexRender cell={cell} />
                        </TableCell>
                      )
                    })}
                  </TableRow>
                ))}
          </TableBody>
        </Table>
      </TableContainer>
    </Card>
  )
}

function OrderCards({ items, fetching, now }: { items: Order[] | undefined; fetching: boolean; now: number }) {
  return (
    <CardList label={copy.table.label} loading={items === undefined} fetching={fetching} updatingLabel={copy.updating}>
      {items?.map((order) => (
        <ListCard key={order.id}>
          <Stack direction="row" spacing={1.5} sx={{ alignItems: 'flex-start', justifyContent: 'space-between' }}>
            <Box sx={{ minWidth: 0 }}>
              <OrderLink order={order} />
              <Typography variant="body2" component="div" sx={{ overflowWrap: 'anywhere' }}>
                {order.vendor_name}
              </Typography>
              <Typography variant="caption" component="div" color="textSecondary">
                {formatWhen(order.placed_at)}
              </Typography>
            </Box>
            <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
              <Typography variant="body1" component="span" sx={tabular}>
                {formatINR(order.total_paise)}
              </Typography>
              <RowChevron />
            </Stack>
          </Stack>
          <Typography variant="body2" component="div" color="textSecondary" sx={{ mt: 1 }}>
            {`${methodOf(order.payment_method)} · ${paymentOf(order.payment_status)}`}
          </Typography>
          <Box sx={{ mt: 1 }}>
            <Statuses order={order} now={now} />
          </Box>
        </ListCard>
      ))}
    </CardList>
  )
}

// #460: every brand's orders. The tab is kept in the address (?status=…), so Back returns to it.
export default function OrderList() {
  useModuleTitle(copy.title)
  const [search, setSearch] = useSearchParams()
  const requested = search.get('status')
  const tab: TabKey = isTab(requested) ? requested : 'placed'
  const orders = useOrders(tab === 'all' ? undefined : tab)
  const compact = useCompact()
  const tabsId = useId()
  // "Overdue" is judged once per visit, not on every render.
  const [now] = useState(() => Date.now())

  const select = (next: TabKey) => setSearch(next === 'placed' ? {} : { status: next }, { replace: true })
  const items = orders.data?.items
  const total = orders.data?.total ?? 0

  let content
  if (orders.isError && !items) {
    content = (
      <Banner
        tone="error"
        title={copy.list.error.title}
        action={
          <Button variant="outlined" size="small" onClick={() => void orders.refetch()} disabled={orders.isFetching}>
            {copy.list.error.retry}
          </Button>
        }
      >
        {orders.error.message}
      </Banner>
    )
  } else if (items && items.length === 0) {
    content = (
      <Card>
        <EmptyState
          illustration="box"
          title={copy.list.empty[tab].title}
          body={copy.list.empty[tab].body}
          action={
            tab === 'all' ? undefined : (
              <Button variant="outlined" onClick={() => select('all')}>
                {copy.list.showAll}
              </Button>
            )
          }
        />
      </Card>
    )
  } else {
    const List = compact ? OrderCards : OrderTable
    content = (
      <Stack spacing={2}>
        {orders.isError && <Banner tone="error" title={copy.list.error.title}>{orders.error.message}</Banner>}
        <List items={items} fetching={orders.isFetching} now={now} />
        {orders.hasNextPage && (
          <Stack spacing={1} sx={{ alignItems: 'center' }}>
            <Typography variant="body2" color="textSecondary">
              {copy.showing(items?.length ?? 0, total)}
            </Typography>
            <Button variant="outlined" {...onePress(() => void orders.fetchNextPage())} disabled={orders.isFetchingNextPage} sx={{ minHeight: { xs: 44, md: 0 }, width: { xs: '100%', sm: 'auto' } }}>
              {orders.isFetchingNextPage ? copy.showingMore : copy.showMore}
            </Button>
          </Stack>
        )}
      </Stack>
    )
  }

  return (
    <>
      <PageHeader title={copy.title} subtitle={copy.subtitle} />
      <Stack spacing={3}>
        <Tabs value={tab} onChange={(_, next: TabKey) => select(next)} aria-label={copy.tabsLabel} {...scrollingTabs} textColor="inherit" sx={tabsSx}>
          {copy.tabs.map((t) => (
            <Tab key={t.key} value={t.key} id={`${tabsId}-tab-${t.key}`} aria-controls={`${tabsId}-panel`} label={t.label} sx={tabSx} />
          ))}
        </Tabs>
        <Box role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-tab-${tab}`}>
          {content}
        </Box>
      </Stack>
    </>
  )
}
