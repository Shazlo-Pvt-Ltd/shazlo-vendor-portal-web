import { Box, Button, Card, IconButton, Skeleton, Stack, Typography } from '@mui/material'
import { Banner, fontFamily, neutral, radius, StatusPill } from '@shazlo/ui'
import { Copy, RefreshCw, X } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, type ReactNode, type Ref } from 'react'
import type * as M from '../../../api/model'
import { publishingCopy } from '../../../copy/publishing'
import { formatCount, formatRelative, formatStamp } from '../../../lib/format'
import { outboxPillOf } from '../../../lib/status'
import { formatUntil } from './when'

const copy = publishingCopy.details
type OutboxEvent = M.OutboxEvent

const icon = { size: 18, strokeWidth: 1.75, 'aria-hidden': true } as const

// A fact about the event: its label in semibold, the value in regular ink.
function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '112px minmax(0, 1fr)', gap: 1.5, py: 0.75, borderBottom: `1px solid ${neutral.line}`, '&:last-of-type': { borderBottom: 0 } }}>
      <Typography component="dt" variant="subtitle2" color="textSecondary">
        {label}
      </Typography>
      <Typography component="dd" variant="body2" sx={{ m: 0, minWidth: 0, overflowWrap: 'anywhere' }}>
        {children}
      </Typography>
    </Box>
  )
}

// The payload and history come from the event's own read, which the card waits for.
type Detail = { data: M.OutboxDetail | undefined; error: Error | null; missing: boolean; isFetching: boolean; refetch: () => unknown }

type Props = {
  event: OutboxEvent | undefined
  detail: Detail
  retrying: boolean
  retryError: string | null
  onRetry: () => void
  onCopy: () => void
  onClose: () => void
}

const scrollBoxSx = { m: 0, overflow: 'auto', '&:focus-visible': { outline: `2px solid ${neutral.inkSecondary}`, outlineOffset: 2 } } as const

// The retry button is disabled while it works, and a browser drops the focus of a disabled button.
// When the work is done, put the keyboard back: on Retry now, or on Close if the event was delivered.
function useFocusAfter(working: boolean) {
  const again = useRef<HTMLButtonElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const was = useRef(working)
  useEffect(() => {
    const finished = was.current && !working
    was.current = working
    if (finished && (!document.activeElement || document.activeElement === document.body)) (again.current ?? close.current)?.focus()
  }, [working])
  return { again, close }
}

function CloseButton({ onClose, ref }: { onClose: () => void; ref?: Ref<HTMLButtonElement> }) {
  return (
    <IconButton ref={ref} aria-label={copy.close} onClick={onClose} size="small" sx={{ color: neutral.inkSecondary, mt: -0.5, mr: -1 }}>
      <X size={18} strokeWidth={1.75} aria-hidden="true" />
    </IconButton>
  )
}

function Loading() {
  return (
    <Stack role="status" aria-label={copy.loading} spacing={1}>
      <Skeleton variant="text" width="40%" />
      <Skeleton variant="rounded" height={120} />
    </Stack>
  )
}

function LoadError({ detail }: { detail: Detail }) {
  if (detail.missing) return <Banner tone="error" title={copy.loadFailed}>{copy.notFound}</Banner>
  return (
    <Banner
      tone="error"
      title={copy.loadFailed}
      action={
        <Button variant="outlined" size="small" onClick={() => void detail.refetch()} disabled={detail.isFetching}>
          {copy.tryAgain}
        </Button>
      }
    >
      {detail.error?.message}
    </Banner>
  )
}

function SectionLabel({ id, children }: { id?: string; children: string }) {
  return (
    <Typography id={id} variant="subtitle2" component="p" color="textSecondary" sx={{ mb: 0.75 }}>
      {children}
    </Typography>
  )
}

function Payload({ payload }: { payload: M.OutboxDetail['payload'] }) {
  // A payload can be hundreds of kilobytes: written out once, not on every render.
  const text = useMemo(() => JSON.stringify(payload, null, 2), [payload])
  return (
    <Box>
      <SectionLabel>{copy.payload}</SectionLabel>
      <Box
        component="pre"
        role="region"
        aria-label={copy.payload}
        tabIndex={0}
        sx={{
          ...scrollBoxSx,
          p: 1.5,
          maxHeight: 280,
          fontFamily: fontFamily.mono,
          fontSize: 12,
          lineHeight: '18px',
          whiteSpace: 'pre',
          bgcolor: neutral.canvas,
          color: neutral.ink,
          border: `1px solid ${neutral.line}`,
          borderRadius: `${radius.control}px`,
        }}
      >
        {text}
      </Box>
    </Box>
  )
}

// What happened to the event, newest first.
function History({ entries }: { entries: M.OutboxDetail['history'] }) {
  const labelId = useId()
  return (
    <Box>
      <SectionLabel id={labelId}>{copy.history}</SectionLabel>
      <Box component="ul" aria-labelledby={labelId} tabIndex={0} sx={{ ...scrollBoxSx, p: 0, listStyle: 'none', maxHeight: 200 }}>
        {entries.map((entry, i) => (
          <Box component="li" key={`${entry.at}-${i}`} sx={{ py: 0.75, borderBottom: `1px solid ${neutral.line}`, '&:last-of-type': { borderBottom: 0 } }}>
            <Typography component="time" dateTime={entry.at} variant="caption" color="textSecondary" sx={{ display: 'block' }}>
              {formatStamp(entry.at)}
            </Typography>
            <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>
              {entry.text}
            </Typography>
          </Box>
        ))}
      </Box>
    </Box>
  )
}

// The chosen event: what was sent, how it went, and the two things a reviewer can do about it.
export function EventDetails({ event, detail, retrying, retryError, onRetry, onCopy, onClose }: Props) {
  const headingId = useId()
  const { again: retryRef, close: closeRef } = useFocusAfter(retrying)
  // A linked event that is not on the list has nothing to show until it is read.
  if (!event) {
    return (
      <Card component="section" aria-label={copy.label} sx={{ p: { xs: 2, sm: 2.5 } }}>
        <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 1 }}>
          <CloseButton onClose={onClose} />
        </Box>
        {detail.error || detail.missing ? <LoadError detail={detail} /> : <Loading />}
      </Card>
    )
  }
  const pill = outboxPillOf(event.status)
  const data = detail.data
  return (
    <Card component="section" aria-label={copy.label} sx={{ p: { xs: 2, sm: 2.5 } }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'flex-start', justifyContent: 'space-between' }}>
        <Box sx={{ minWidth: 0 }}>
          <Typography id={headingId} variant="h2" component="h2" sx={{ overflowWrap: 'anywhere' }}>
            {event.subject}
          </Typography>
          <Box sx={{ mt: 0.75 }}>
            <StatusPill status={pill.status} label={pill.label} />
          </Box>
        </Box>
        <CloseButton ref={closeRef} onClose={onClose} />
      </Stack>

      <Box component="dl" sx={{ my: 2 }}>
        <Field label={copy.event}>
          <Typography variant="mono" component="span">
            {event.event}
          </Typography>
        </Field>
        <Field label={copy.vendor}>{event.vendor.name}</Field>
        <Field label={copy.created}>{formatStamp(event.created_at)}</Field>
        <Field label={copy.tries}>
          <Box component="span" sx={{ fontVariantNumeric: 'tabular-nums' }}>
            {formatCount(event.tries)}
          </Box>
        </Field>
        <Field label={copy.lastAttempt}>{event.last_attempt_at ? formatRelative(event.last_attempt_at) : '—'}</Field>
        {event.status !== 'delivered' && <Field label={copy.nextAttempt}>{event.next_attempt_at ? formatUntil(event.next_attempt_at) : '—'}</Field>}
      </Box>

      <Stack spacing={2}>
        {event.last_error && (
          <Banner tone="error" title={copy.lastError}>
            <Box component="span" sx={{ overflowWrap: 'anywhere' }}>
              {event.last_error}
            </Box>
          </Banner>
        )}
        {retryError && (
          <Banner tone="error" title={copy.retryFailed}>
            <Box component="span" sx={{ overflowWrap: 'anywhere' }}>
              {retryError}
            </Box>
          </Banner>
        )}

        {data ? <Payload payload={data.payload} /> : detail.error || detail.missing ? <LoadError detail={detail} /> : <Loading />}
        {data && data.history.length > 0 && <History entries={data.history} />}

        <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
          {event.status !== 'delivered' && !detail.missing && (
            <Button ref={retryRef} variant="contained" startIcon={<RefreshCw {...icon} />} onClick={onRetry} disabled={retrying}>
              {retrying ? copy.retrying : copy.retry}
            </Button>
          )}
          <Button variant="outlined" startIcon={<Copy {...icon} />} onClick={onCopy} disabled={!data}>
            {copy.copy}
          </Button>
        </Stack>
      </Stack>
    </Card>
  )
}
