import { Box, Stack, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material'
import { emphasis, neutral, PageHeader, radius, SectionCard, StatusPill } from '@shazlo/ui'
import { GitCompareArrows, Smartphone } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useParams } from 'react-router'
import { ApiError } from '../../api/http'
import { useApproveReview, useBrandReview, useRejectReview } from '../../api/queries'
import type * as M from '../../api/model'
import { CardTitle } from '../../components/CardTitle'
import { Picture } from '../../components/Picture'
import { reviewCopy } from '../../copy/review'
import { usePhone } from '../../lib/responsive'
import { decisionPill, queuePill } from '../../lib/status'
import { useModuleTitle } from '../../runtime/runtime'
import { DecisionBar, DecisionCard, useChecklist } from './DecisionCard'
import { StackedCompare } from './ProductDetails'
import { decidedOf, DecisionResult, HistoryCard, LoadError, NotFound, QueueNav, ReviewColumns, ReviewSkeleton, submittedLine, submitterOf } from './parts'
import { PhonePreview } from './PhonePreview'
import { SendBackDialog } from './SendBackDialog'
import { useDecision } from './useDecision'

const copy = reviewCopy.brand
type Profile = M.BrandProfile
type Field = keyof Profile
// Returns and delivery now live in the seller's store details, so the brand page no longer changes them.
const FIELDS = (Object.keys(copy.fields) as Field[]).filter((f) => f !== 'return_policy' && f !== 'dispatch_time')
const isField = (key: string): key is Field => (FIELDS as string[]).includes(key)

// A-07: a brand page submission beside the live page, with what changed, the checklist and the decision.
export default function BrandReview() {
  const { id = '' } = useParams()
  // The id is the review's (the queue's item id), not the vendor's.
  return <Review key={id} id={id} />
}

function Thumb({ url, alt }: { url: string | null; alt: string }) {
  if (!url) return <>{copy.changes.noImage}</>
  return <Picture src={url} alt={alt} fallback={<>{copy.imageFailed(alt)}</>} sx={{ display: 'block', width: 160, maxWidth: '100%', aspectRatio: '8 / 3', objectFit: 'cover', borderRadius: `${radius.control}px`, border: `1px solid ${neutral.line}` }} />
}

function valueOf(field: Field, profile: Profile, when: 'before' | 'after'): ReactNode {
  const label = `${copy.fields[field]} ${when === 'before' ? copy.changes.before.toLowerCase() : copy.changes.after.toLowerCase()}`
  if (field === 'cover_url' || field === 'logo_url') return <Thumb url={profile[field]} alt={label} />
  const raw = profile[field]
  return raw || '—'
}

const cellSx = { verticalAlign: 'top', overflowWrap: 'anywhere', whiteSpace: 'pre-line' } as const

// Each changed field, the live value struck through and the submitted one beside it.
function ChangesCard({ live, draft, changed }: { live: Profile; draft: Profile; changed: string[] }) {
  const fields = FIELDS.filter((f) => changed.includes(f))
  const phone = usePhone()
  const before = (f: Field) => (
    <Box component="del" sx={{ color: neutral.inkTertiary, textDecorationThickness: '1px' }}>
      {valueOf(f, live, 'before')}
    </Box>
  )
  const after = (f: Field) => (
    <Box component="ins" sx={{ textDecoration: 'none' }}>
      {valueOf(f, draft, 'after')}
    </Box>
  )
  return (
    <SectionCard title={<CardTitle icon={GitCompareArrows}>{copy.changes.title}</CardTitle>} padded={fields.length === 0}>
      {fields.length > 0 && phone ? (
        <StackedCompare
          items={fields.map((f) => ({
            key: f,
            field: copy.fields[f],
            rows: [
              { label: copy.preview.live, value: before(f) },
              { label: copy.preview.draft, value: after(f) },
            ],
          }))}
        />
      ) : fields.length === 0 ? (
        <Typography variant="body2" color="textSecondary">
          {copy.changes.none}
        </Typography>
      ) : (
        <Box sx={{ overflowX: 'auto' }}>
          <Table aria-label={copy.changes.title} sx={{ tableLayout: 'fixed', minWidth: 480 }}>
            <TableHead>
              <TableRow>
                <TableCell component="th" scope="col" sx={{ width: '22%' }}>
                  {reviewCopy.product.compare.field}
                </TableCell>
                <TableCell component="th" scope="col">
                  {copy.preview.live}
                </TableCell>
                <TableCell component="th" scope="col">
                  {copy.preview.draft}
                </TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {fields.map((f) => (
                <TableRow key={f}>
                  <TableCell component="th" scope="row" sx={{ ...cellSx, ...emphasis.semibold, color: neutral.inkSecondary }}>
                    {copy.fields[f]}
                  </TableCell>
                  <TableCell sx={cellSx}>{before(f)}</TableCell>
                  <TableCell sx={cellSx}>{after(f)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}
    </SectionCard>
  )
}

function Review({ id }: { id: string }) {
  const review = useBrandReview(id)
  const data = review.data
  const notFound = review.error instanceof ApiError && review.error.status === 404
  const vendor = data?.vendor.name ?? ''
  useModuleTitle(data ? copy.title(vendor) : notFound ? copy.notFoundTitle : copy.pageTitle)

  const seller = data ? submitterOf(data.history, vendor) : ''
  const held = data?.held ?? false
  const decision = useDecision({
    approve: useApproveReview(id, data?.version),
    reject: useRejectReview(id, data?.version),
    reload: () => void review.refetch(),
    toasts: { approved: held ? copy.toast.approvedHeld(vendor) : copy.toast.approved(vendor), sentBack: copy.toast.sentBack(vendor, seller) },
  })
  const [sending, setSending] = useState(false)
  const checklist = useChecklist(copy.checks, data?.version)
  const phone = usePhone()

  if (review.isPending) return <ReviewSkeleton />
  if (notFound) return <NotFound title={copy.notFound} body={copy.notFoundBody} />
  // Reading it again can fail (after a decision, say): what is on screen stays.
  if (!data) return <LoadError page={copy.pageTitle} onRetry={() => void review.refetch()} />

  const decided = decision.outcome?.decision ?? decidedOf(data.status)
  const kind = queuePill({ kind: 'brand_page', change: data.live ? 'edit' : 'new', resubmission: 0 })
  const pills = decided ? (
    <StatusPill {...decisionPill[decided]} />
  ) : (
    <>
      <StatusPill status="pending" label={reviewCopy.product.pending} />
      <StatusPill {...kind} />
    </>
  )
  const changed = data.changed_fields.filter(isField)

  return (
    <>
      <QueueNav prev={data.prev} next={data.next} />
      <PageHeader title={copy.heading(vendor)} status={pills} subtitle={`${vendor} · ${submittedLine(data.submitted_at)}`} />
      <Stack spacing={3}>
        <DecisionResult decided={decided} held={held} decision={decision} history={data.history} next={data.next} seller={seller} where="brand page" />
        <ReviewColumns
          main={
            <>
              <SectionCard title={<CardTitle icon={Smartphone}>{copy.preview.title}</CardTitle>}>
                <Box sx={{ display: 'grid', gridTemplateColumns: data.live ? 'repeat(auto-fit, minmax(min(240px, 100%), 1fr))' : 'minmax(0, 1fr)', gap: 3, pt: 1 }}>
                  {data.live && <PhonePreview heading={copy.preview.live} brandName={vendor} profile={data.live} />}
                  <PhonePreview heading={copy.preview.draft} brandName={vendor} profile={data.draft} note={data.live ? undefined : copy.preview.notLive} />
                </Box>
              </SectionCard>
              {data.live && <ChangesCard live={data.live} draft={data.draft} changed={changed} />}
            </>
          }
          side={
            <>
              {!decided && <DecisionCard checklist={checklist} held={held} withActions={!phone} approving={decision.approving} onApprove={decision.approve} onSendBack={() => setSending(true)} />}
              <HistoryCard history={data.history} />
            </>
          }
        />
      </Stack>
      {phone && !decided && <DecisionBar checklist={checklist} held={held} approving={decision.approving} onApprove={decision.approve} onSendBack={() => setSending(true)} />}
      <SendBackDialog open={sending && !decided} subject={copy.title(vendor)} reasons={reviewCopy.brandReasons} onClose={() => setSending(false)} onSubmit={decision.sendBack} />
    </>
  )
}
