import { Box, Button, Dialog, Skeleton, Stack, Tab, Tabs, Typography } from '@mui/material'
import { Banner, EmptyState, PageHeader, StatFigure } from '@shazlo/ui'
import { RefreshCw } from 'lucide-react'
import { useId, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'react-router'
import { useOutbox, useOutboxEvent, useRetryEvent, useRetryFailed, useSummary } from '../../api/queries'
import type * as M from '../../api/model'
import { TabLabel, tabSx, tabsSx } from '../../components/tabs'
import { publishingCopy as copy } from '../../copy/publishing'
import { formatCount } from '../../lib/format'
import { phoneFullWidth, scrollingTabs, statGrid, useCompact, usePhone } from '../../lib/responsive'
import { isOutboxStatus } from '../../lib/status'
import { useModuleTitle, useRuntime } from '../../runtime/runtime'
import { EventCards } from './parts/EventCards'
import { EventDetails } from './parts/EventDetails'
import { EventsTable } from './parts/EventsTable'
import { onePress, useFocusAfter } from '../../components/press'

type OutboxEvent = M.OutboxEvent
type Counts = M.OutboxPage['counts']
type TabKey = (typeof copy.tabs)[number]['key']

const icon = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const
const message = (error: unknown) => (error instanceof Error ? error.message : '')

function StatusTabs({ value, counts, onChange }: { value: TabKey; counts: Counts | undefined; onChange: (key: TabKey) => void }) {
  return (
    <Tabs
      value={value}
      onChange={(_, key: TabKey) => onChange(key)}
      {...scrollingTabs}
      aria-label={copy.tabsLabel}
      textColor="inherit"
      sx={tabsSx}
    >
      {copy.tabs.map((tab) => (
        <Tab key={tab.key} value={tab.key} sx={tabSx} label={<TabLabel text={tab.label} count={counts?.[tab.key]} />} />
      ))}
    </Tabs>
  )
}

function Figures() {
  const summary = useSummary()
  const p = summary.data?.publishing
  const value = (n: number | undefined) => (p ? formatCount(n) : summary.isPending ? <Skeleton variant="text" width={56} component="span" sx={{ display: 'inline-block' }} /> : '—')
  return (
    <Box component="section" aria-label={copy.figures.label} sx={statGrid}>
      <StatFigure label={copy.figures.delivered} value={value(p?.delivered_24h)} baseline={copy.figures.deliveredBaseline} />
      <StatFigure label={copy.figures.waiting} value={value(p?.waiting)} baseline={copy.figures.waitingBaseline} />
      <StatFigure label={copy.figures.retrying} value={value(p?.retrying)} baseline={copy.figures.retryingBaseline} />
      <StatFigure label={copy.figures.failed} value={value(p?.failed)} baseline={copy.figures.failedBaseline} />
    </Box>
  )
}

// The page's main action. With nothing failed it stays visible but disabled, and says why.
function RetryAll({ failed, pending, onRetry, otherwise }: { failed: number | undefined; pending: boolean; onRetry: () => void; otherwise: () => HTMLElement | null | undefined }) {
  const reasonId = useId()
  const button = useRef<HTMLButtonElement>(null)
  // With nothing left to retry the button stays disabled: the keyboard goes to the chosen tab.
  useFocusAfter(pending, () => [button.current, otherwise()])
  const none = failed === 0
  return (
    <Stack spacing={0.5} sx={{ alignItems: { xs: 'stretch', sm: 'flex-start', md: 'flex-end' }, ...phoneFullWidth }}>
      <Button ref={button} variant="contained" startIcon={<RefreshCw {...icon} />} {...onePress(onRetry)} disabled={failed === undefined || none || pending} aria-describedby={none ? reasonId : undefined}>
        {pending ? copy.retryAllRunning : copy.retryAll(failed ?? 0)}
      </Button>
      {none && (
        <Typography id={reasonId} variant="caption" color="textSecondary">
          {copy.nothingFailed}
        </Typography>
      )}
    </Stack>
  )
}

export default function Publishing() {
  useModuleTitle(copy.title)
  const { toast } = useRuntime()
  const compact = useCompact()
  const phone = usePhone()
  const [search, setSearch] = useSearchParams()
  // The filter comes from the link (Shazlo One's home deep-links each status) or a tab.
  const statusParam = search.get('status')
  const status = isOutboxStatus(statusParam) ? statusParam : undefined
  const selectedId = search.get('event')
  // On a phone the event stays in its sheet while that fades out after closing.
  const [sheetId, setSheetId] = useState(selectedId)
  if (selectedId !== null && selectedId !== sheetId) setSheetId(selectedId)
  const shownId = selectedId ?? (compact ? sheetId : null)

  const query = useOutbox(status)
  const { data } = query
  const retryOne = useRetryEvent()
  const retryFailed = useRetryFailed()
  const [retryError, setRetryError] = useState<{ id: string; text: string } | null>(null)
  const [retryAllError, setRetryAllError] = useState<string | null>(null)
  // What is being sent now (event ids, and '' for all of them), known at once, before any redraw.
  const sending = useRef(new Set<string>())
  const tabs = useRef<HTMLDivElement>(null)

  async function once(key: string, send: () => Promise<void>) {
    if (sending.current.has(key)) return
    sending.current.add(key)
    try {
      await send()
    } finally {
      sending.current.delete(key)
    }
  }

  // The chosen event is read on its own, so it stays in the panel when it leaves the tab (a retried
  // failure is waiting again). Until it arrives the card shows what the list knows.
  const detail = useOutboxEvent(shownId)
  const selected: OutboxEvent | undefined = shownId && !detail.missing ? (detail.data ?? data?.items.find((e) => e.id === shownId)) : undefined

  function setParam(key: 'status' | 'event', value: string | undefined, replace = false) {
    setSearch(
      (current) => {
        const next = new URLSearchParams(current)
        if (value) next.set(key, value)
        else next.delete(key)
        return next
      },
      { replace },
    )
  }

  const select = (event: OutboxEvent) => setParam('event', event.id, selectedId !== null)
  // Back goes where the admin came from, not to the event they just closed.
  const closeDetails = () => setParam('event', undefined, true)

  async function retry(event: OutboxEvent) {
    setRetryError(null)
    try {
      await retryOne.mutateAsync(event.id)
      toast('success', copy.details.retried)
    } catch (error) {
      setRetryError({ id: event.id, text: message(error) })
    }
  }

  async function retryAll() {
    setRetryAllError(null)
    try {
      const { retried } = await retryFailed.mutateAsync()
      toast('success', copy.retriedAll(retried))
    } catch (error) {
      setRetryAllError(message(error))
    }
  }

  async function copyPayload() {
    try {
      await navigator.clipboard.writeText(JSON.stringify(detail.data?.payload, null, 2))
      toast('success', copy.details.copied)
    } catch {
      toast('error', copy.details.copyFailed)
    }
  }

  const errorBanner = query.isError ? (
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
  ) : null

  let table: ReactNode
  if (query.isError && !data) {
    table = null
  } else if (data && data.items.length === 0) {
    const empty = copy.empty[status ?? 'all']
    table = (
      <EmptyState
        illustration="box"
        title={empty.title}
        body={empty.body}
        action={
          status ? (
            <Button variant="outlined" onClick={() => setParam('status', undefined)}>
              {copy.empty.showAll}
            </Button>
          ) : undefined
        }
      />
    )
  } else {
    table = compact ? <EventCards items={data?.items} fetching={query.isFetching} selectedId={selectedId} onSelect={select} /> : <EventsTable items={data?.items} fetching={query.isFetching} selectedId={selectedId} onSelect={select} />
  }

  const details = shownId ? (
    <EventDetails
      event={selected}
      detail={detail}
      retrying={retryOne.isPending && retryOne.variables === shownId}
      retryError={retryError?.id === shownId ? retryError.text : null}
      onRetry={() => selected && void once(selected.id, () => retry(selected))}
      onCopy={() => void copyPayload()}
      onClose={closeDetails}
    />
  ) : null

  return (
    <>
      <PageHeader title={copy.title} subtitle={copy.subtitle} actions={<RetryAll failed={data?.counts.failed} pending={retryFailed.isPending} onRetry={() => void once('', retryAll)} otherwise={() => tabs.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')} />} />
      <Stack spacing={3}>
        <Figures />
        <Stack spacing={2}>
          {retryAllError && (
            <Banner tone="error" title={copy.retryAllFailed} onClose={() => setRetryAllError(null)}>
              {retryAllError}
            </Banner>
          )}
          {errorBanner}
          <Box ref={tabs} sx={{ minWidth: 0 }}>
            <StatusTabs value={status ?? 'all'} counts={data?.counts} onChange={(key) => setParam('status', key === 'all' ? undefined : key)} />
          </Box>
          <Box sx={{ display: 'grid', gap: 3, alignItems: 'start', gridTemplateColumns: details && !compact ? { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) 320px' } : 'minmax(0, 1fr)' }}>
            <Stack spacing={2} sx={{ minWidth: 0 }}>
              {table}
              {data && data.items.length > 0 && data.total > data.items.length && (
                <Stack direction="row" spacing={2} useFlexGap sx={{ alignItems: 'center', justifyContent: 'center', flexWrap: 'wrap' }}>
                  <Typography variant="body2" color="textSecondary">
                    {copy.showing(data.items.length, data.total)}
                  </Typography>
                  {query.hasNextPage && (
                    <Button variant="outlined" onClick={() => void query.fetchNextPage()} disabled={query.isFetchingNextPage}>
                      {query.isFetchingNextPage ? copy.showingMore : copy.showMore}
                    </Button>
                  )}
                </Stack>
              )}
            </Stack>
            {details && !compact && <Box sx={{ position: { md: 'sticky' }, top: { md: 16 }, minWidth: 0 }}>{details}</Box>}
          </Box>
        </Stack>
      </Stack>
      {/* Under 900 px the details open over the list: the whole screen on a phone. */}
      {compact && (
        <Dialog open={selectedId !== null} onClose={closeDetails} fullScreen={phone} fullWidth maxWidth="sm" slotProps={{ paper: { 'aria-label': copy.details.label }, transition: { onExited: () => setSheetId(null) } }}>
          <Box sx={{ '& > .MuiCard-root': { border: 0, borderRadius: 0 } }}>{details}</Box>
        </Dialog>
      )}
    </>
  )
}
