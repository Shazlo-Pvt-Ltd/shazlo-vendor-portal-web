import { Box, Button, Stack, Tab, Tabs, useMediaQuery } from '@mui/material'
import type { Theme } from '@mui/material/styles'
import { Banner, brand, EmptyState, neutral, PageHeader } from '@shazlo/ui'
import { useEffect, useId, useRef, useState } from 'react'
import { Link as RouterLink, useSearchParams } from 'react-router'
import type { Schemas } from '../../api/model'
import { useReviews, useSummary } from '../../api/queries'
import { paths } from '../../app/paths'
import { reviewCopy as copy } from '../../copy/review'
import { srOnly } from '../../lib/a11y'
import { formatCount } from '../../lib/format'
import { useHeld, useSession } from '../../session/AuthProvider'
import { HowReviewWorks } from './HowReviewWorks'
import { endVisit, previousVisit } from './lastVisit'
import { DecidedCard, ListsSkeleton, WaitingCard } from './ReviewLists'
import { REFRESH_MS, sinceOf, statusChanges } from './rules'

const TABS = ['all', 'waiting', 'rejected', 'approved'] as const
type TabKey = (typeof TABS)[number]
const isTab = (value: string | null): value is TabKey => TABS.includes(value as TabKey)

const touch = { minHeight: { xs: 44, md: 36 } }
/** How many items a tab shows at first, and how many more each time. */
const STEP = 50

type ReviewState = Schemas['ReviewItem']['state']

function TabLabel({ text, count }: { text: string; count: number | undefined }) {
  return (
    <span>
      {text}
      {count != null && (
        <>
          {' '}
          <Box component="span" sx={{ color: neutral.inkSecondary, fontVariantNumeric: 'tabular-nums' }}>
            {formatCount(count)}
          </Box>
        </>
      )}
    </span>
  )
}

// V-09: what is in the queue, what was decided, and how review works.
export default function ReviewStatus() {
  const desktop = useMediaQuery((t: Theme) => t.breakpoints.up('md'), { noSsr: true })
  const [params, setParams] = useSearchParams()
  const requested = params.get('tab')
  const tab: TabKey = isTab(requested) ? requested : 'all'
  const [shown, setShown] = useState(STEP)
  const reviews = useReviews(tab === 'all' ? undefined : tab, shown)
  const counts = reviews.data?.counts
  const items = reviews.data?.items ?? []
  const waiting = items.filter((r) => r.state === 'waiting')
  // On All, a big import in the queue can take most of the page: the latest decisions are then read on their own.
  const inPage = items.length - waiting.length
  const behind = tab === 'all' && !reviews.data?.reading && counts !== undefined && inPage < Math.min(STEP, counts.rejected + counts.approved)
  const decidedBefore = useReviews('decided', STEP, behind)
  const decided = behind ? (decidedBefore.data?.items ?? []) : items.filter((r) => r.state !== 'waiting' && (tab === 'all' || r.state === tab))
  const oldest = useSummary().data?.oldest_waiting_hours ?? null
  const id = useId()
  const { user } = useSession()
  const lastLoginAt = user?.last_login_at
  // Approved items of a seller whose own application is in review are not in the app yet.
  const held = useHeld()

  // Main's "new since your last visit": decisions after the previous visit in this tab (or, on the
  // first one, after signing in) are marked. Leaving the page records this visit.
  const [since] = useState(() => sinceOf(previousVisit(), lastLoginAt))
  useEffect(() => () => endVisit(), [])

  // Decisions arrive while the page is open: ask every minute (and when the window regains focus).
  const refetch = useRef(() => {})
  useEffect(() => {
    refetch.current = () => {
      void reviews.refetch()
      if (behind) void decidedBefore.refetch()
    }
  })
  useEffect(() => {
    const timer = window.setInterval(() => refetch.current(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [])

  // A decision that arrives while the seller watches is read out, not only redrawn.
  const seen = useRef(new Map<string, ReviewState>())
  const [announcement, setAnnouncement] = useState('')
  useEffect(() => {
    const now = reviews.data?.newest
    if (!now) return
    const changes = statusChanges(seen.current, now, held)
    if (changes.length > 0) setAnnouncement(copy.announce.updated(changes.join(' ')))
    for (const item of now) seen.current.set(item.id, item.state)
  }, [reviews.data, held])

  const select = (next: TabKey) => {
    setShown(STEP)
    setParams(
      (prev) => {
        const p = new URLSearchParams(prev)
        if (next === 'all') p.delete('tab')
        else p.set('tab', next)
        return p
      },
      { replace: true },
    )
  }

  const nothingYet = counts?.all === 0

  let panel
  // Never call a list empty before it was read.
  if (reviews.isPending || reviews.data?.reading || (behind && decidedBefore.isPending)) panel = <ListsSkeleton />
  else if (reviews.isError || (behind && decidedBefore.isError))
    panel = (
      <Banner
        tone="error"
        title={copy.error}
        action={
          <Button variant="outlined" sx={touch} onClick={() => refetch.current()}>
            {copy.retry}
          </Button>
        }
      />
    )
  else
    panel = (
      <Stack spacing={{ xs: 2.5, md: 3 }}>
        {tab !== 'rejected' && tab !== 'approved' && <WaitingCard items={waiting} total={counts?.waiting ?? waiting.length} compact={!desktop} held={held} />}
        {tab !== 'waiting' && <DecidedCard items={decided} all={behind ? (decidedBefore.data?.newest ?? []) : reviews.data.newest} since={since} filter={tab} compact={!desktop} held={held} />}
        {(reviews.data.older || (reviews.isPlaceholderData && shown > STEP)) && (
          <Button variant="outlined" onClick={() => setShown((n) => n + STEP)} disabled={reviews.isPlaceholderData} sx={{ ...touch, alignSelf: 'center' }}>
            {reviews.isPlaceholderData ? copy.olderLoading : copy.older}
          </Button>
        )}
      </Stack>
    )

  return (
    <>
      <PageHeader title={copy.title} subtitle={copy.subtitle} />
      <Stack spacing={{ xs: 2.5, md: 3 }}>
        <Banner tone="info" title={oldest == null ? copy.queue : `${copy.queue} ${copy.oldest(oldest)}`} />
        <Box sx={{ display: 'grid', gridTemplateColumns: desktop ? 'minmax(0, 2fr) minmax(0, 1fr)' : 'minmax(0, 1fr)', gap: { xs: 2.5, md: 3 }, alignItems: 'start' }}>
          <Box sx={{ minWidth: 0 }}>
            {nothingYet ? (
              <EmptyState
                illustration="clock"
                title={copy.nothing.title}
                body={copy.nothing.body}
                tip={copy.nothing.tip}
                action={
                  <Button variant="contained" component={RouterLink} to={paths.newProduct} sx={touch}>
                    {copy.addProduct}
                  </Button>
                }
              />
            ) : (
              <>
                <Tabs
                  value={tab}
                  onChange={(_, next: TabKey) => select(next)}
                  aria-label={copy.tabsLabel}
                  variant="scrollable"
                  scrollButtons={false}
                  sx={{
                    mb: { xs: 2, md: 2.5 },
                    borderBottom: `1px solid ${neutral.line}`,
                    // Four tabs fit a phone, sharing the spare width; the narrowest (320 px) with smaller words.
                    '& .MuiTab-root': { color: neutral.inkSecondary, minHeight: 48, minWidth: { xs: 0, sm: 90 }, px: { xs: 0.5, sm: 2 }, flexGrow: { xs: 1, sm: 0 }, '@media (max-width: 359.95px)': { px: 0.25, fontSize: '0.75rem' } },
                    '& .MuiTab-root.Mui-selected': { color: neutral.ink },
                    '& .MuiTabs-indicator': { backgroundColor: brand.brown },
                  }}
                >
                  {TABS.map((key) => (
                    <Tab key={key} value={key} id={`${id}-tab-${key}`} aria-controls={`${id}-panel`} label={<TabLabel text={copy.tabs[key]} count={counts?.[key]} />} />
                  ))}
                </Tabs>
                <Box role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${tab}`}>
                  {panel}
                </Box>
              </>
            )}
          </Box>
          <Box sx={{ minWidth: 0 }}>
            <HowReviewWorks held={held} />
          </Box>
        </Box>
      </Stack>
      <Box data-testid="review-announcer" role="status" aria-live="polite" sx={srOnly}>
        {announcement}
      </Box>
    </>
  )
}
