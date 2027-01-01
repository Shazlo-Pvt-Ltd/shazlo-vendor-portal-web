import { Box, Checkbox, Chip, Divider, FormControl, FormControlLabel, FormHelperText, Grid, InputAdornment, Link, Stack, TextField, Typography } from '@mui/material'
import { emphasis, radius, SectionCard, status, statusBackground } from '@shazlo/ui'
import { AlertTriangle, BadgeCheck, Briefcase, CheckCircle2, FileText, Landmark, RotateCcw, ShieldCheck, Store, Truck, UserRound, Wallet, type LucideIcon } from 'lucide-react'
import { useId, type FormEventHandler, type ReactNode } from 'react'
import type { UseFormRegisterReturn, UseFormReturn } from 'react-hook-form'
import type * as M from '../../../api/model'
import { CardTitle } from '../../../components/CardTitle'
import { sellsText, vendorDetailCopy } from '../../../copy/vendors'
import { srOnly } from '../../../lib/a11y'
import { formatRate, waitingProposal } from '../../../lib/commission'
import { fieldProps, noAsterisk } from '../../../lib/forms'
import { usePhone } from '../../../lib/responsive'
import { asksOwnWork, type ApprovalValues } from './approval'
import { CommissionCard } from './CommissionCard'

const copy = vendorDetailCopy
const a = copy.application
type Vendor = M.VendorDetail

const tabular = { fontVariantNumeric: 'tabular-nums' } as const

// What the portal's sign-up accepts (its lib/validators.ts): an Instagram handle, with or without its
// @, or a web address, with or without https://.
const HANDLE = /^@?(?!.*\.\.)[a-z0-9._]{1,30}$/i
const BARE_ADDRESS = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i
const DOTTED_HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/

/**
 * Where a brand's "Instagram or website" answer leads, or undefined when it is no address to link to.
 * A handle (`@kalkistudio`, `kalki_studio`) is its Instagram profile, as in the portal; a bare address
 * (`kalkistudio.in`) is taken as https. Only a plain https address is linked: `javascript:`, `http:`,
 * credentials or an empty user name (`https://@kalkistudio`) are not.
 */
export function siteHref(site: string): string | undefined {
  const text = site.trim()
  const hasScheme = /^[a-z][a-z0-9+.-]*:/i.test(text)
  if (text.startsWith('@') || (!hasScheme && !BARE_ADDRESS.test(text))) {
    return HANDLE.test(text) ? `https://www.instagram.com/${text.replace(/^@/, '')}` : undefined
  }
  const href = hasScheme ? text : `https://${text}`
  // A user name, even an empty one, before the host: the link would not go where it reads.
  if (/[\s\\]/.test(href) || /^https:\/\/[^/?#]*@/i.test(href)) return undefined
  try {
    const url = new URL(href)
    return url.protocol === 'https:' && url.username === '' && url.password === '' && DOTTED_HOST.test(url.hostname) ? href : undefined
  } catch {
    return undefined
  }
}

/** The address as a link that opens in a new tab; an answer that is no plain https address stays text. */
export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  const url = siteHref(href)
  // Wrapped like the link, so a long one cannot push a phone's page sideways.
  if (url === undefined) return <Box component="span" sx={{ overflowWrap: 'anywhere' }}>{children}</Box>
  return (
    <Link href={url} target="_blank" rel="noopener noreferrer" sx={{ overflowWrap: 'anywhere' }}>
      {children}
      <Box component="span" sx={srOnly}>
        {' '}
        {copy.opensInNewTab}
      </Box>
    </Link>
  )
}

// An answer: its label in semibold, the answer in regular ink.
function Row({ term, children }: { term: string; children: ReactNode }) {
  return (
    <>
      <Typography component="dt" variant="subtitle2" color="textSecondary" sx={{ pt: '1px' }}>
        {term}
      </Typography>
      <Typography component="dd" variant="body1" sx={{ m: 0, minWidth: 0, maxWidth: '68ch', overflowWrap: 'anywhere' }}>
        {children}
      </Typography>
    </>
  )
}

const NotGiven = () => (
  <Box component="span" sx={{ color: 'text.secondary' }}>
    {copy.notGiven}
  </Box>
)

// A topic the brand has not saved.
const Missing = ({ term }: { term: string }) => (
  <Row term={term}>
    <NotGiven />
  </Row>
)

// One topic of the sign-up (spec §5): a small heading, with its icon, over its answers.
function Topic({ title, icon, children }: { title: string; icon: LucideIcon; children: ReactNode }) {
  const id = useId()
  return (
    <Box component="section" aria-labelledby={id}>
      <Typography id={id} variant="h3" component="h3" sx={{ mb: 1.25 }}>
        <CardTitle icon={icon}>{title}</CardTitle>
      </Typography>
      <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '180px 1fr' }, columnGap: 3, rowGap: { xs: 0.5, sm: 1.25 }, m: 0, '& dd': { mb: { xs: 1.25, sm: 0 } } }}>
        {children}
      </Box>
    </Box>
  )
}

// Good or not, in words and an icon.
function Marked({ ok, children }: { ok: boolean; children: string }) {
  const Icon = ok ? CheckCircle2 : AlertTriangle
  return (
    <Box component="span" sx={{ display: 'inline-flex', gap: 0.75, alignItems: 'flex-start' }}>
      <Box component="span" sx={{ color: ok ? status.success : status.error, display: 'flex', pt: '3px', flexShrink: 0 }}>
        <Icon size={16} strokeWidth={1.75} aria-hidden="true" />
      </Box>
      <span>{children}</span>
    </Box>
  )
}

function Agreed({ ok, children }: { ok: boolean; children?: string }) {
  return <Marked ok={ok}>{`${ok ? a.agreed : a.notAgreed}${children ? `. ${children}` : ''}`}</Marked>
}

function DeliveryRows({ delivery }: { delivery: M.Delivery | null }) {
  if (!delivery) return <Missing term={a.whoDelivers} />
  if (delivery.by === 'shazlo') {
    const p = delivery.pickup_address
    return (
      <>
        <Row term={a.whoDelivers}>{a.shazloDelivery}</Row>
        <Row term={a.pickup}>{`${p.line}, ${p.area}, ${p.city} ${p.pin}`}</Row>
      </>
    )
  }
  return (
    <>
      <Row term={a.whoDelivers}>{a.ownDelivery}</Row>
      <Row term={a.areas}>
        {delivery.all_india ? (
          a.allIndia
        ) : (
          <Stack component="span" direction="row" useFlexGap sx={{ gap: 0.75, flexWrap: 'wrap' }}>
            {delivery.places.map((place) => (
              <Chip key={place} label={place} size="small" variant="outlined" component="span" />
            ))}
          </Stack>
        )}
      </Row>
      <Row term={a.deliveryTime}>{a.days[delivery.days]}</Row>
    </>
  )
}

function ReturnRows({ returns }: { returns: M.Returns | null }) {
  if (!returns) return <Missing term={a.returnWindow} />
  if (returns.window_days === 0) return <Row term={a.returnWindow}>{a.noReturns}</Row>
  return (
    <>
      <Row term={a.returnWindow}>{a.windowDays(returns.window_days)}</Row>
      {returns.condition && <Row term={a.condition}>{a.conditions[returns.condition]}</Row>}
      {returns.refund_days != null && <Row term={a.refund}>{a.refundDays(returns.refund_days)}</Row>}
    </>
  )
}

function PayoutRows({ payout }: { payout: M.Payout | null }) {
  if (!payout) return <Missing term={a.payoutTo} />
  if (payout.method === 'upi') {
    return (
      <>
        <Row term={a.payoutTo}>{a.upiId}</Row>
        <Row term={a.upiId}>{payout.upi_masked}</Row>
      </>
    )
  }
  return (
    <>
      <Row term={a.payoutTo}>{a.bankAccount}</Row>
      <Row term={a.account}>
        <Box component="span" sx={tabular}>{`${payout.bank_name} · ${a.masked(payout.account_last4)}`}</Box>
      </Row>
      <Row term={a.ifsc}>
        <Typography variant="mono" component="span" sx={{ fontSize: 14 }}>
          {payout.ifsc}
        </Typography>
      </Row>
      <Row term={a.accountHolder}>{payout.account_holder}</Row>
    </>
  )
}

function takes({ cash, upi }: NonNullable<M.Application['pay_on_delivery']>) {
  if (cash && upi) return a.cashAndUpi
  if (cash) return a.cashOnly
  return upi ? a.upiOnly : a.neither
}

// Everything the brand gave at sign-up, one topic at a time. Payout numbers come masked.
function ApplicationCard({ vendor }: { vendor: Vendor }) {
  const app = vendor.application
  return (
    <SectionCard title={<CardTitle icon={FileText}>{a.title}</CardTitle>}>
      <Stack spacing={2.5} divider={<Divider flexItem />}>
        <Topic title={a.sections.brand} icon={Store}>
          <Row term={a.sells}>{sellsText(vendor.sells)}</Row>
          <Row term={a.shipsFrom}>{vendor.city || <NotGiven />}</Row>
          <Row term={a.link}>{app.instagram_or_website ? <ExternalLink href={app.instagram_or_website}>{app.instagram_or_website}</ExternalLink> : <NotGiven />}</Row>
        </Topic>
        <Topic title={a.sections.contact} icon={UserRound}>
          <Row term={a.name}>{vendor.owner_name}</Row>
          <Row term={a.mobile}>
            <Typography variant="mono" component="span" sx={{ fontSize: 14 }}>
              {vendor.phone}
            </Typography>
          </Row>
          <Row term={a.email}>
            {vendor.email}
            {vendor.owner_email_verified !== null && (
              <Box component="span" sx={{ display: 'block' }}>
                <Marked ok={vendor.owner_email_verified}>{vendor.owner_email_verified ? a.emailVerified : a.emailUnverified}</Marked>
              </Box>
            )}
          </Row>
        </Topic>
        <Topic title={a.sections.delivery} icon={Truck}>
          <DeliveryRows delivery={app.delivery} />
        </Topic>
        <Topic title={a.sections.returns} icon={RotateCcw}>
          <ReturnRows returns={app.returns} />
        </Topic>
        <Topic title={a.sections.payment} icon={Wallet}>
          <Row term={a.takes}>{app.pay_on_delivery ? takes(app.pay_on_delivery) : <NotGiven />}</Row>
        </Topic>
        <Topic title={a.sections.payouts} icon={Landmark}>
          <PayoutRows payout={app.payout} />
        </Topic>
        <Topic title={a.sections.business} icon={Briefcase}>
          <Row term={a.legalName}>{app.legal_name ?? <NotGiven />}</Row>
          <Row term={a.gst}>
            {app.gst_number ? (
              <Typography variant="mono" component="span" sx={{ fontSize: 14 }}>
                {app.gst_number}
              </Typography>
            ) : (
              <NotGiven />
            )}
          </Row>
          <Row term={a.proposed}>{app.proposed_commission_bps == null ? a.noProposal : <Box component="span" sx={tabular}>{formatRate(app.proposed_commission_bps)}</Box>}</Row>
          <Row term={a.terms}>
            <Agreed ok={app.agreed_terms} />
          </Row>
          <Row term={a.priceRule}>
            {app.agreed_price_rule === null ? <NotGiven /> : <Agreed ok={app.agreed_price_rule}>{a.priceRuleText}</Agreed>}
          </Row>
        </Topic>
      </Stack>
    </SectionCard>
  )
}

// Each check says passed or needs a look in words and an icon; a failing one is tinted.
function ChecksCard({ checks }: { checks: Vendor['checks'] }) {
  const failing = checks.filter((check) => !check.ok).length
  return (
    <SectionCard
      title={<CardTitle icon={ShieldCheck}>{copy.checks.title}</CardTitle>}
      action={
        <Typography variant="body2" sx={{ color: failing ? status.error : 'text.secondary' }}>
          {failing ? copy.checks.needLook(failing) : copy.checks.allPassed}
        </Typography>
      }
    >
      <Stack component="ul" spacing={0.5} sx={{ listStyle: 'none', p: 0, m: 0 }}>
        {checks.map((check) => {
          const Icon = check.ok ? CheckCircle2 : AlertTriangle
          return (
            <Stack
              key={check.label}
              component="li"
              direction="row"
              spacing={1.5}
              data-state={check.ok ? 'pass' : 'fail'}
              sx={{ alignItems: 'flex-start', py: 1, px: 1.5, mx: -1.5, borderRadius: `${radius.card}px`, bgcolor: check.ok ? undefined : statusBackground.error }}
            >
              <Box component="span" sx={{ color: check.ok ? status.success : status.error, display: 'flex', pt: '2px', flexShrink: 0 }}>
                <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
              </Box>
              <Box sx={{ minWidth: 0 }}>
                <Box component="span" sx={srOnly}>
                  {check.ok ? copy.checks.passed : copy.checks.failed}
                </Box>
                <Typography variant="body1" sx={emphasis.semibold}>
                  {check.label}
                </Typography>
                <Typography variant="body2" color="textSecondary" sx={{ overflowWrap: 'anywhere' }}>
                  {check.note}
                </Typography>
              </Box>
            </Stack>
          )
        })}
      </Stack>
    </SectionCard>
  )
}

// A confirmation the reviewer ticks, with its own error under it.
function Tick({ field, label, error, disabled }: { field: UseFormRegisterReturn; label: string; error: string | undefined; disabled: boolean }) {
  const errorId = useId()
  const { ref, ...input } = field
  return (
    <FormControl error={Boolean(error)}>
      <FormControlLabel
        control={
          <Checkbox
            {...input}
            disabled={disabled}
            // MUI 9 takes the input's ref through its slot; RHF focuses it on an error.
            slotProps={{ input: { ref, 'aria-invalid': Boolean(error), 'aria-describedby': error ? errorId : undefined } as object }}
          />
        }
        label={label}
      />
      {error && <FormHelperText id={errorId}>{error}</FormHelperText>}
    </FormControl>
  )
}

// The rate is required and has no default: it starts from the brand's proposal, or empty.
function ApprovalCard({ vendor, form, onSubmit, disabled }: { vendor: Vendor; form: UseFormReturn<ApprovalValues>; onSubmit: FormEventHandler; disabled: boolean }) {
  const c = copy.approval
  const { register, formState } = form
  const { errors } = formState
  const hintId = useId()
  const proposal = waitingProposal(vendor.commission)
  const rules = vendor.commission.rules
  const rateHint = `${proposal == null ? c.noProposalHint : c.proposedHint(formatRate(proposal))} ${c.rulesHint(formatRate(rules.max_bps), rules.decimals)}`
  return (
    <SectionCard title={<CardTitle icon={BadgeCheck}>{c.title}</CardTitle>}>
      <Box component="form" noValidate onSubmit={onSubmit} aria-describedby={hintId}>
        <Stack spacing={2.5}>
          <TextField
            {...fieldProps(register('commission'), errors.commission, rateHint)}
            label={c.commission}
            required
            autoComplete="off"
            disabled={disabled}
            slotProps={{
              ...noAsterisk,
              htmlInput: { inputMode: 'decimal', style: tabular },
              input: { endAdornment: <InputAdornment position="end">%</InputAdornment> },
            }}
          />
          {/* The login address cannot be changed by approving: it is shown, not asked. */}
          <TextField label={c.email} value={vendor.email} type="email" helperText={c.emailHint} slotProps={{ htmlInput: { readOnly: true } }} />
          <Tick field={register('agreement')} label={c.agreement} error={errors.agreement?.message} disabled={disabled} />
          {asksOwnWork(vendor) && <Tick field={register('own_work')} label={c.ownWork} error={errors.own_work?.message} disabled={disabled} />}
          <Typography id={hintId} variant="body2" color="textSecondary">
            {c.hint}
          </Typography>
        </Stack>
      </Box>
    </SectionCard>
  )
}

type Props = {
  vendor: Vendor
  open: boolean
  form: UseFormReturn<ApprovalValues>
  onApprove: FormEventHandler
  approving: boolean
  onCommissionDone: (banner: string, toast: string) => void
  onCommissionFailed: (error: Error) => void
}

export function ApplicationTab({ vendor, open, form, onApprove, approving, onCommissionDone, onCommissionFailed }: Props) {
  const phone = usePhone()
  const brandOnShazlo = vendor.status === 'approved' || vendor.status === 'suspended'
  let side: ReactNode = null
  if (open) side = <ApprovalCard vendor={vendor} form={form} onSubmit={onApprove} disabled={approving} />
  // The header holds the page's primary button for a suspended brand (Reactivate).
  else if (brandOnShazlo) side = <CommissionCard vendor={vendor} primary={vendor.status !== 'suspended'} onDone={onCommissionDone} onFailed={onCommissionFailed} />

  const sideColumn = side && (
    <Grid size={{ xs: 12, md: 4 }}>
      <Box sx={{ position: { md: 'sticky' }, top: { md: 16 } }}>{side}</Box>
    </Grid>
  )
  // On a phone a brand's commission comes first, above the long application; an application is
  // read before its approval settings.
  const commissionFirst = phone && brandOnShazlo
  return (
    <Grid container spacing={3}>
      {commissionFirst && sideColumn}
      <Grid size={{ xs: 12, md: 8 }}>
        <Stack spacing={3}>
          <ApplicationCard vendor={vendor} />
          <ChecksCard checks={vendor.checks} />
        </Stack>
      </Grid>
      {!commissionFirst && sideColumn}
    </Grid>
  )
}
