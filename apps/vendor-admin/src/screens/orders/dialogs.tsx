import { zodResolver } from '@hookform/resolvers/zod'
import { Box, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, InputAdornment, Stack, TextField, Typography } from '@mui/material'
import { Banner, emphasis } from '@shazlo/ui'
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type SubmitEvent } from 'react'
import { useForm, useWatch } from 'react-hook-form'
import { z } from 'zod'
import { ApiError } from '../../api/http'
import { useOrderAction, type OrderAction } from '../../api/queries'
import type * as M from '../../api/model'
import { useFocusAfter } from '../../components/press'
import { ordersCopy } from '../../copy/orders'
import { formatINR } from '../../lib/format'
import { fieldProps, noAsterisk } from '../../lib/forms'
import { usePhone } from '../../lib/responsive'
import { rupeeText, toPaise } from './money'

const copy = ordersCopy.dialog
const errors = copy.errors

export type OrderDialogKind = 'deliver' | 'courier' | 'cancel' | 'collected' | 'refund'

type Values = { note: string; courier_name: string; tracking_ref: string; reason: string; amount: string; reference: string }
type Name = keyof Values

// vendor-api's limits, and its name for a field where the form's differs.
const API_FIELD: Record<string, Name> = { note: 'note', courier_name: 'courier_name', tracking_ref: 'tracking_ref', reason: 'reason', amount_paise: 'amount', reference: 'reference' }

const words = (max: number, required?: string) => {
  const text = z.string().trim().max(max, errors.long(max))
  return required ? text.min(1, required) : text
}

// A collected amount is the order's total exactly; a refund is anything above nothing up to it.
const amount = (kind: 'collected' | 'refund', total: number) =>
  z.string().superRefine((typed, ctx) => {
    const paise = toPaise(typed)
    const problem =
      paise === null ? errors.amount : kind === 'collected' ? (paise === total ? null : errors.notTotal(formatINR(total))) : paise === 0 ? errors.zero : paise > total ? errors.aboveTotal(formatINR(total)) : null
    if (problem) ctx.addIssue({ code: 'custom', message: problem })
  })

function schemaOf(kind: OrderDialogKind, total: number) {
  const any = z.string()
  const base = { note: any, courier_name: any, tracking_ref: any, reason: any, amount: any, reference: any }
  switch (kind) {
    case 'deliver':
      return z.object({ ...base, note: words(1000) })
    case 'courier':
      return z.object({ ...base, courier_name: words(100, errors.courier), tracking_ref: words(100, errors.tracking) })
    case 'cancel':
      return z.object({ ...base, reason: words(1000, errors.cancelReason) })
    case 'collected':
      return z.object({ ...base, amount: amount('collected', total), reference: words(200, errors.reference) })
    case 'refund':
      return z.object({ ...base, amount: amount('refund', total), reason: words(1000, errors.refundReason) })
  }
}

// No answer, or an answer that does not say what happened, may have changed the order. vendor-api's
// own 503 says whether it did.
function failureOf(error: unknown): string {
  if (error instanceof ApiError && (error.status === 0 || (error.status >= 500 && error.code !== 'service_unavailable'))) return errors.unanswered
  return error instanceof Error && error.message ? error.message : errors.unanswered
}

export type Done = { kind: OrderDialogKind; state: M.OrderState | null; amount_paise: number | null }

type Props = {
  kind: OrderDialogKind
  open: boolean
  order: M.Order
  onClose: () => void
  onDone: (done: Done) => void
  // Refused: the order is not what the dialog showed. It closes, and the page says why.
  onRefused: (message: string) => void
  onExited: () => void
}

// One action on one order: the order's number and total, what happens, and its fields. Mounted anew
// each time it is opened, so a payment or a refund gets one new key and keeps it while tried again.
export function OrderDialog({ kind, open, order, onClose, onDone, onRefused, onExited }: Props) {
  const titleId = useId()
  const bodyId = useId()
  const orderId = useId()
  const phone = usePhone()
  const action = useOrderAction(order.id)
  const [key] = useState(() => crypto.randomUUID())
  const total = order.total_paise
  // A payment or refund that may have been taken is sent again only as it was, under its own key.
  const oldRefund = kind === 'refund' && order.refund?.state === 'unconfirmed' ? order.refund : null
  const oldPayment = kind === 'collected' && order.collection?.state === 'unconfirmed' ? order.collection : null
  const maybeMade = oldRefund ?? oldPayment
  const schema = useMemo(() => schemaOf(kind, total), [kind, total])
  const { register, handleSubmit, setError, setValue, clearErrors, control, formState } = useForm<Values>({
    resolver: zodResolver(schema),
    defaultValues: { note: '', courier_name: '', tracking_ref: '', reason: '', amount: kind === 'collected' || kind === 'refund' ? rupeeText(total) : '', reference: '' },
  })
  const typed = useWatch({ control, name: 'amount' })
  const busy = formState.isSubmitting || action.isPending
  const failure = formState.errors.root?.server?.message
  const confirmRef = useRef<HTMLButtonElement>(null)
  useFocusAfter(busy, () => (failure === undefined ? [] : [confirmRef.current]))
  // Set from the first submit until it fails: a double click or a held Enter sends nothing more.
  const sending = useRef(false)

  useEffect(() => {
    if (!maybeMade) return
    setValue('amount', rupeeText(maybeMade.amount_paise))
    if ('reason' in maybeMade) setValue('reason', maybeMade.reason)
    else setValue('reference', maybeMade.reference)
    clearErrors(['amount', 'reason', 'reference'])
  }, [maybeMade, setValue, clearErrors])

  const requestOf = (values: Values): OrderAction => {
    switch (kind) {
      case 'deliver':
        return { action: 'deliver', body: values.note.trim() ? { note: values.note.trim() } : {} }
      case 'courier':
        return { action: 'delivery', body: { courier_name: values.courier_name.trim(), tracking_ref: values.tracking_ref.trim() } }
      case 'cancel':
        return { action: 'cancel', body: { reason: values.reason.trim() } }
      case 'collected':
        return oldPayment?.idempotency_key
          ? { action: 'payment-collected', key: oldPayment.idempotency_key, body: { amount_paise: oldPayment.amount_paise, reference: oldPayment.reference } }
          : { action: 'payment-collected', key, body: { amount_paise: toPaise(values.amount)!, reference: values.reference.trim() } }
      case 'refund':
        return oldRefund?.idempotency_key
          ? { action: 'refund', key: oldRefund.idempotency_key, body: { amount_paise: oldRefund.amount_paise, reason: oldRefund.reason } }
          : { action: 'refund', key, body: { amount_paise: toPaise(values.amount)!, reason: values.reason.trim() } }
    }
  }

  const send = async (values: Values) => {
    if (sending.current) return
    sending.current = true
    const request = requestOf(values)
    try {
      const state = await action.mutateAsync(request)
      onDone({ kind, state, amount_paise: 'amount_paise' in request.body ? request.body.amount_paise : null })
    } catch (error) {
      sending.current = false
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) return onRefused(error.message)
      const fields = error instanceof ApiError && error.status === 422 ? Object.entries(error.fields).filter(([name]) => Object.hasOwn(API_FIELD, name)) : []
      if (fields.length === 0) return setError('root.server', { type: 'server', message: failureOf(error) })
      fields.forEach(([name, message], index) => setError(API_FIELD[name]!, { type: 'server', message }, { shouldFocus: index === 0 }))
    }
  }
  const submit = (event: SubmitEvent) => void handleSubmit(send)(event)

  // A held Enter that opened the dialog must not go on to send it.
  const noRepeat = (event: KeyboardEvent) => {
    if (event.repeat && event.key === 'Enter') event.preventDefault()
  }
  // Nor the second click of the double click that opened it.
  const noSecondClick = (event: MouseEvent) => {
    if (event.detail > 1) event.preventDefault()
  }

  const paise = toPaise(typed ?? '')
  const shown = paise ? formatINR(paise) : null
  const title = { deliver: copy.deliver.title, courier: copy.courier.title, cancel: copy.cancel.title, collected: copy.collected.title, refund: copy.refund.title }[kind](order.number)
  const body = oldRefund ? copy.refund.lockedBody : oldPayment ? copy.collected.lockedBody : kind === 'refund' && order.status === 'cancelled' ? copy.refund.cancelledBody : copy[kind].body
  const confirm = {
    deliver: copy.deliver.confirm,
    courier: copy.courier.confirm,
    cancel: copy.cancel.confirm,
    collected: shown ? copy.collected.confirm(shown) : copy.collected.confirmPlain,
    refund: shown ? copy.refund.confirm(shown) : copy.refund.confirmPlain,
  }[kind]
  const pending = kind === 'refund' || kind === 'collected' ? copy.sending : copy.saving

  const field = (name: Name, label: string, extra: { multiline?: boolean; hint?: string; optional?: boolean; autoFocus?: boolean; money?: boolean } = {}) => (
    <TextField
      {...fieldProps(register(name), formState.errors[name], extra.hint)}
      label={label}
      required={!extra.optional}
      autoFocus={extra.autoFocus}
      autoComplete="off"
      multiline={extra.multiline}
      minRows={extra.multiline ? 3 : undefined}
      disabled={busy}
      slotProps={{
        ...noAsterisk,
        htmlInput: extra.money ? { inputMode: 'decimal' } : undefined,
        input: { readOnly: maybeMade !== null, ...(extra.money ? { startAdornment: <InputAdornment position="start">₹</InputAdornment> } : null) },
      }}
    />
  )

  return (
    <Dialog
      open={open}
      onClose={busy ? undefined : onClose}
      aria-labelledby={titleId}
      aria-describedby={`${orderId} ${bodyId}`}
      maxWidth="sm"
      fullWidth
      fullScreen={phone}
      slotProps={{ transition: { onExited } }}
    >
      <Box component="form" noValidate onSubmit={submit} onKeyDown={noRepeat} sx={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }}>
        <DialogTitle id={titleId} variant="h2" component="h2" sx={{ pb: 1, px: { xs: 2, sm: 3 }, overflowWrap: 'anywhere' }}>
          {title}
        </DialogTitle>
        <DialogContent sx={{ px: { xs: 2, sm: 3 } }}>
          <Stack spacing={2.5}>
            <Box>
              <Typography id={orderId} variant="body1" sx={{ ...emphasis.semibold, fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }}>
                {copy.order(order.number, formatINR(total))}
              </Typography>
              <DialogContentText id={bodyId} variant="body1" sx={{ mt: 0.5 }}>
                {body}
              </DialogContentText>
            </Box>
            {kind === 'deliver' && field('note', copy.deliver.label, { multiline: true, hint: copy.deliver.hint, optional: true, autoFocus: true })}
            {kind === 'courier' && (
              <>
                {field('courier_name', copy.courier.name, { autoFocus: true })}
                {field('tracking_ref', copy.courier.tracking)}
              </>
            )}
            {kind === 'cancel' && field('reason', copy.cancel.label, { multiline: true, autoFocus: true })}
            {kind === 'collected' && (
              <>
                {field('amount', copy.collected.amount, { money: true })}
                {field('reference', copy.collected.reference, { autoFocus: true })}
              </>
            )}
            {kind === 'refund' && (
              <>
                {field('amount', copy.refund.amount, { money: true })}
                {field('reason', copy.refund.reason, { multiline: true, autoFocus: true })}
              </>
            )}
          </Stack>
        </DialogContent>
        {failure !== undefined && (
          <Box sx={{ px: { xs: 2, sm: 3 }, pt: 1 }}>
            <Banner tone="error" title={copy.failed}>
              {failure}
            </Banner>
          </Box>
        )}
        <DialogActions sx={{ px: { xs: 2, sm: 3 }, pt: 1.5, pb: 'calc(20px + env(safe-area-inset-bottom, 0px))', gap: 1, flexDirection: { xs: 'column-reverse', sm: 'row' }, alignItems: { xs: 'stretch', sm: 'center' }, '& > :not(style) ~ :not(style)': { ml: { xs: 0, sm: 1 } }, '& .MuiButton-root': { minHeight: { xs: 44, sm: 0 } } }}>
          <Button variant="text" onClick={onClose} disabled={busy}>
            {copy.close}
          </Button>
          <Button ref={confirmRef} type="submit" variant="contained" disabled={busy} onClick={noSecondClick}>
            {busy ? pending : confirm}
          </Button>
        </DialogActions>
      </Box>
    </Dialog>
  )
}
