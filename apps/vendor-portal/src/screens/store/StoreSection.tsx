import { Box, Button, Link, Skeleton, Stack, Typography } from '@mui/material'
import { Banner, PageHeader } from '@shazlo/ui'
import { ChevronLeft } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Link as RouterLink, useNavigate, useParams } from 'react-router'
import { ApiError } from '../../api/errors'
import type { Schemas } from '../../api/model'
import { useIfsc, useSaveStoreSection, useStoreDetails } from '../../api/queries'
import { useCrumb } from '../../app/crumbs'
import { useDocumentTitle } from '../../app/title'
import { paths } from '../../app/paths'
import { LeaveDialog } from '../../components/LeaveDialog'
import { storeCopy as copy } from '../../copy/store'
import { useLeaveGuard } from '../../hooks/useUnsavedChanges'
import { failureOf } from '../../lib/failure'
import type { FieldErrors } from '../../lib/storeDetails'
import { PasswordField } from '../../security/PasswordField'
import { registerSensitiveReset } from '../../security/sensitiveState'
import { useCountdown } from '../../session/useCountdown'
import { FORM_MAX_WIDTH, useNavMode } from '../../shell/layout'
import { StickyFooter } from '../../shell/StickyFooter'
import { useSession } from '../../session/AuthProvider'
import { WaitBanner } from '../auth/WaitBanner'
import { ErrorSummary, touch } from './topics/controls'
import { TopicFields } from './topics/forms'
import { answersFrom, checkTopic, FIELD_ORDER, fieldId, hasErrors, isTopic, OWNER_ONLY_TOPICS, placesOf, sectionBody, TOPIC_TITLES, unknownIfsc, type Topic, type TopicAnswers } from './topics/model'
import { payoutLine } from './topics/summary'
import { useFormErrors } from './topics/useFormErrors'

// What the summary page shows after a save (in the page, never a toast).
export type SavedState = { saved: Topic; wasIncomplete: boolean }

// Changing where the money goes asks for the owner's password again (vendor-api issue 381), after the
// payout's own answers. Its messages are kept with the answers', under the name vendor-api uses.
const PASSWORD = 'current_password'
const PAYOUT_CHANGE_ORDER: readonly string[] = [...FIELD_ORDER.payout, PASSWORD]
// Room for more than vendor-api's 128 characters, so a pasted password that is too long is named, not cut short.
const passwordSlots = { htmlInput: { maxLength: 256 } }

// A topic shown as a page of its own (Payouts): no link back to Store details, and a save stays on
// the page, which shows `notice` under its title. `onSubmit` runs at every press of Save, before the
// answers are checked.
export type Panel = { topic: Topic; notice: ReactNode; onSubmit: () => void; onSaved: (saved: SavedState) => void }

// Store details › one topic (spec §5): the same fields as sign-up, with Save instead of Continue.
// On phones it is a full-screen task (the route says so): Back in the top bar, Save in a sticky footer.
export function StoreSectionPage({ panel }: { panel?: Panel }) {
  const { section } = useParams()
  const topic = panel ? panel.topic : isTopic(section) ? section : null
  useCrumb(topic ? TOPIC_TITLES[topic] : null)
  useDocumentTitle(topic ? TOPIC_TITLES[topic] : copy.section.unknownTitle)
  const details = useStoreDetails()
  const owner = useSession().role === 'owner'

  if (!topic) return <UnknownSection />
  if (!owner && OWNER_ONLY_TOPICS.has(topic)) return <OwnerOnly topic={topic} />
  if (details.data) return <SectionForm key={topic} topic={topic} details={details.data} panel={panel} />
  if (details.isError) {
    return (
      <Frame standalone={Boolean(panel)}>
        <PageHeader title={TOPIC_TITLES[topic]} />
        <Banner
          tone="error"
          title={copy.page.loadError}
          action={
            <Button variant="outlined" onClick={() => void details.refetch()} disabled={details.isFetching} sx={touch}>
              {copy.page.retry}
            </Button>
          }
        >
          {details.error.message}
        </Banner>
      </Frame>
    )
  }
  return (
    <Frame standalone={Boolean(panel)}>
      <PageHeader title={TOPIC_TITLES[topic]} />
      <Stack role="status" aria-label={copy.page.loading} aria-busy="true" spacing={3}>
        {[0, 1, 2].map((i) => (
          <Box key={i}>
            <Skeleton variant="text" width={160} />
            <Skeleton variant="rounded" height={56} />
          </Box>
        ))}
      </Stack>
    </Frame>
  )
}

// Forms are one column, at most 680 px: centred on tablets, on the left beside the desktop sidebar.
function Frame({ children, onSubmit, standalone }: { children: ReactNode; onSubmit?: (e: FormEvent) => void; standalone?: boolean }) {
  const mode = useNavMode()
  return (
    <Box component={onSubmit ? 'form' : 'div'} noValidate={onSubmit ? true : undefined} onSubmit={onSubmit} sx={{ maxWidth: FORM_MAX_WIDTH, mx: mode === 'tablet' ? 'auto' : 0 }}>
      {/* Phones have Back in the top bar. */}
      {mode !== 'phone' && !standalone && (
        <Link component={RouterLink} to={paths.storeDetails} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, minHeight: 44, mb: 1, typography: 'body1' }}>
          <ChevronLeft size={18} strokeWidth={1.75} aria-hidden="true" />
          {copy.section.back}
        </Link>
      )}
      {children}
    </Box>
  )
}

// Staff who open payouts or business details by address: vendor-api would refuse their save (403).
function OwnerOnly({ topic }: { topic: Topic }) {
  return (
    <Frame>
      <PageHeader title={TOPIC_TITLES[topic]} />
      <Banner tone="info" title={copy.section.ownerOnly}>
        {copy.section.ownerOnlyBody}
      </Banner>
    </Frame>
  )
}

function UnknownSection() {
  return (
    // Its button is the way back.
    <Frame standalone>
      <PageHeader title={copy.section.unknownTitle} subtitle={copy.section.unknownBody} />
      <Button variant="outlined" component={RouterLink} to={paths.storeDetails} sx={touch}>
        {copy.section.back}
      </Button>
    </Frame>
  )
}

function SectionForm({ topic, details, panel }: { topic: Topic; details: Schemas['StoreDetails']; panel?: Panel }) {
  const navigate = useNavigate()
  const save = useSaveStoreSection()
  const email = useSession().user?.email ?? ''
  const [saved] = useState<TopicAnswers>(() => answersFrom(details))
  const [answers, setAnswers] = useState(saved)
  const [failure, setFailure] = useState<string | null>(null)
  const asksPassword = topic === 'payout'
  const [password, setPassword] = useState('')
  const guard = useLeaveGuard(password !== '' || JSON.stringify(answers[topic]) !== JSON.stringify(saved[topic]))
  const form = useFormErrors(asksPassword ? PAYOUT_CHANGE_ORDER : FIELD_ORDER[topic])
  const wait = useCountdown()
  // A typed password never outlives the session.
  useEffect(() => registerSensitiveReset(() => setPassword('')), [])
  // Saved once: a second press before the page moves on (isPending is a render late) sends nothing.
  const saving = useRef(false)
  const refusal = useRef<HTMLDivElement>(null)
  // Why it was not saved is said at the top; Save is at the end of the page.
  const refused = failure !== null || wait.active
  useEffect(() => {
    if (refused) refusal.current?.scrollIntoView?.({ block: 'center' })
  }, [refused])
  const payout = answers.payout
  const ifsc = useIfsc(topic === 'payout' && payout.method === 'bank' ? payout.ifsc : null)

  // The answers as their messages see them: a payout's with the password beside them.
  const withPassword = (values: TopicAnswers[Topic], typed: string): unknown => (asksPassword ? { ...values, [PASSWORD]: typed } : values)
  const problemsOf = (values: TopicAnswers[Topic], typed: string): FieldErrors => ({
    ...checkTopic(topic, values),
    ...(asksPassword && !typed ? { [PASSWORD]: copy.payout.passwordRequired } : {}),
  })

  const change = (next: TopicAnswers[Topic]) => {
    setAnswers((all) => ({ ...all, [topic]: next }))
    form.settle(problemsOf(next, password), withPassword(next, password))
  }

  const changePassword = (typed: string) => {
    setPassword(typed)
    form.settle(problemsOf(answers[topic], typed), withPassword(answers[topic], typed))
  }

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    setFailure(null)
    panel?.onSubmit()
    const values = answers[topic]
    const problems = problemsOf(values, password)
    const lookup = topic === 'payout' && payout.method === 'bank' && !problems.ifsc ? unknownIfsc(ifsc.error) : {}
    if (hasErrors(problems) || hasErrors(lookup)) {
      form.show(problems, lookup, withPassword(values, password))
      return
    }
    if (saving.current || wait.active) return
    saving.current = true
    if (topic === 'delivery') {
      // A place typed but not added is added now, so the form shows what was saved if the save fails.
      const d = answers.delivery
      setAnswers((all) => ({ ...all, delivery: { ...d, areas: { ...d.areas, places: d.areas.all_india === false ? placesOf(d) : d.areas.places }, place: '' } }))
    }
    save.mutate(sectionBody(topic, answers, password), {
      onSuccess: () => {
        const done: SavedState = { saved: topic, wasIncomplete: !details.complete }
        if (panel) return panel.onSaved(done)
        guard.allowNext()
        void navigate(paths.storeDetails, { state: done })
      },
      onError: (error) => {
        saving.current = false
        // A failed call keeps no copy of the password or the account number.
        save.reset()
        if (error instanceof ApiError && error.code === 'invalid_current_password') {
          setPassword('')
          form.show({}, { [PASSWORD]: copy.payout.passwordWrong }, withPassword(values, ''))
          return
        }
        if (error instanceof ApiError && error.status === 422 && hasErrors(error.fields)) {
          form.show({}, error.fields, withPassword(values, password))
          return
        }
        // Too many wrong passwords: vendor-api says when it takes another.
        const { retryAfter } = failureOf(error)
        if (retryAfter) wait.start(retryAfter)
        else setFailure(error instanceof ApiError ? error.message : copy.section.failed)
      },
    })
  }

  return (
    <Frame onSubmit={onSubmit} standalone={Boolean(panel)}>
      <PageHeader title={TOPIC_TITLES[topic]} subtitle={copy.section.intro[topic]} />
      {panel?.notice && <Box sx={{ mb: 3 }}>{panel.notice}</Box>}
      {failure && (
        <Box ref={refusal} sx={{ mb: 3 }}>
          <Banner tone="error" title={failure} />
        </Box>
      )}
      {wait.active && (
        <Box ref={refusal} sx={{ mb: 3 }}>
          <WaitBanner seconds={wait.remaining} />
        </Box>
      )}
      <ErrorSummary errors={form.ordered} />
      {topic === 'payout' && details.payout && (
        <Box sx={{ mb: 3 }}>
          <Typography variant="body2" color="textSecondary">
            {copy.payout.current}
          </Typography>
          <Typography variant="body1" sx={{ mt: 0.25 }}>
            {payoutLine(details.payout)}
          </Typography>
          <Typography variant="body2" color="textSecondary" sx={{ mt: 1 }}>
            {copy.payout.changeNote[details.payout.method]}
          </Typography>
        </Box>
      )}
      <TopicFields topic={topic} values={answers[topic]} onChange={change} errors={form.errors} />
      {asksPassword && (
        <Box sx={{ mt: 3 }}>
          {/* Lets a password manager offer the right account's password. */}
          <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
          <PasswordField
            purpose="current"
            id={fieldId(PASSWORD)}
            name={PASSWORD}
            label={copy.payout.password}
            value={password}
            onChange={(e) => changePassword(e.target.value)}
            error={Boolean(form.errors[PASSWORD])}
            helperText={form.errors[PASSWORD] ?? copy.payout.passwordHint}
            fullWidth
            slotProps={passwordSlots}
          />
        </Box>
      )}
      <StickyFooter phoneOnly>
        <Button type="submit" variant="contained" size="large" disabled={save.isPending || wait.active} sx={touch}>
          {save.isPending ? copy.section.saving : copy.section.save}
        </Button>
      </StickyFooter>
      <LeaveDialog open={guard.blocked} onStay={guard.stay} onLeave={guard.leave} />
    </Frame>
  )
}

export default StoreSectionPage
