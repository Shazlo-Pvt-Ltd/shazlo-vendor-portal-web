import { Box, Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, Stack, TextField, Typography } from '@mui/material'
import { radius } from '@shazlo/ui'
import { useId, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ordersCopy } from '../../copy/orders'
import { ignoreRepeatClick } from '../../lib/clicks'
import { useKeyboardInset } from '../../shell/StickyFooter'
import { useIsPhone } from '../../shell/layout'

/** vendor-api's limits (api/orders.py). */
const COURIER_MAX = 100
const REASON_MAX = 1000

export interface SheetProblem {
  message: string
  fields: Record<string, string>
}

// A held Enter key that opened the sheet, or that sent it once, sends nothing more.
const ignoreHeldEnter = (event: KeyboardEvent) => {
  if (event.repeat && event.key === 'Enter') event.preventDefault()
}

interface SheetProps {
  open: boolean
  /** While it sends, it cannot be closed or sent again. */
  sending: boolean
  /** Why the last try changed nothing. */
  problem: SheetProblem | null
  /** The page puts focus on what happened, so it must not go back to the button that opened this. */
  keepFocus: boolean
  onClose: () => void
}

const showProblem = (element: HTMLElement | null) => element?.scrollIntoView?.({ block: 'nearest' })

// A dialog on tablets and laptops; on phones a sheet from the bottom, above the keyboard.
function Sheet({ open, sending, keepFocus, onClose, onSubmit, title, children, actions, problem }: SheetProps & { onSubmit: (event: FormEvent) => void; title: string; children: ReactNode; actions: ReactNode }) {
  const titleId = useId()
  const phone = useIsPhone()
  const keyboard = useKeyboardInset()
  return (
    <Dialog
      open={open}
      onClose={() => !sending && onClose()}
      aria-labelledby={titleId}
      disableRestoreFocus={keepFocus}
      fullWidth
      maxWidth="xs"
      slotProps={{
        paper: {
          sx: phone
            ? { m: 0, mb: `${keyboard}px`, width: '100%', maxWidth: '100%', maxHeight: `calc(100% - ${keyboard + 16}px)`, alignSelf: 'flex-end', borderRadius: `${radius.sheet}px ${radius.sheet}px 0 0`, pb: 'env(safe-area-inset-bottom, 0px)' }
            : { borderRadius: `${radius.sheet}px` },
        },
      }}
    >
      <Box component="form" noValidate onSubmit={onSubmit} onKeyDown={ignoreHeldEnter} sx={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <DialogTitle id={titleId} sx={{ typography: 'h2', pt: 3 }}>
          {title}
        </DialogTitle>
        <DialogContent>
          {children}
          {problem && (
            // On a phone with the keyboard open it is below what shows of the sheet.
            <Typography ref={showProblem} role="alert" variant="body2" color="error" sx={{ mt: 2 }}>
              {problem.message}
            </Typography>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 3, gap: 1, ...(phone && { '& > *': { flex: '1 1 0', minHeight: 48 } }) }}>{actions}</DialogActions>
      </Box>
    </Dialog>
  )
}

const inputSx = { '& .MuiInputBase-input': { fontSize: '1rem' } } as const

export function ShipSheet({ onSubmit, ...sheet }: SheetProps & { onSubmit: (body: { courier_name?: string; tracking_ref?: string }) => void }) {
  const copy = ordersCopy.shipSheet
  // Kept while the sheet is closed, so what was typed is still there after a try that failed.
  const [courier, setCourier] = useState('')
  const [tracking, setTracking] = useState('')
  const trackingInput = useRef<HTMLInputElement>(null)
  return (
    <Sheet
      {...sheet}
      title={copy.title}
      onSubmit={(event) => {
        event.preventDefault()
        onSubmit({
          ...(courier.trim() && { courier_name: courier.trim() }),
          ...(tracking.trim() && { tracking_ref: tracking.trim() }),
        })
      }}
      actions={
        <>
          <Button variant="outlined" onClick={sheet.onClose} disabled={sheet.sending}>
            {copy.close}
          </Button>
          <Button type="submit" variant="contained" disabled={sheet.sending} onClick={ignoreRepeatClick}>
            {sheet.sending ? copy.sending : copy.submit}
          </Button>
        </>
      }
    >
      <DialogContentText sx={{ color: 'text.primary', mb: 2 }}>{copy.body}</DialogContentText>
      <Stack spacing={2}>
        <TextField
          label={copy.courier}
          value={courier}
          onChange={(event) => setCourier(event.target.value)}
          error={Boolean(sheet.problem?.fields.courier_name)}
          helperText={sheet.problem?.fields.courier_name ?? copy.courierHint}
          // "Next" on the phone keyboard: Enter would send the form, and shipping cannot be undone.
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || event.repeat) return
            event.preventDefault()
            trackingInput.current?.focus()
          }}
          fullWidth
          autoComplete="off"
          sx={inputSx}
          slotProps={{ htmlInput: { maxLength: COURIER_MAX, enterKeyHint: 'next' } }}
        />
        <TextField
          inputRef={trackingInput}
          label={copy.tracking}
          value={tracking}
          onChange={(event) => setTracking(event.target.value)}
          error={Boolean(sheet.problem?.fields.tracking_ref)}
          helperText={sheet.problem?.fields.tracking_ref}
          fullWidth
          autoComplete="off"
          sx={inputSx}
          slotProps={{ htmlInput: { maxLength: COURIER_MAX, autoCapitalize: 'characters', autoCorrect: 'off', spellCheck: false, enterKeyHint: 'send' } }}
        />
      </Stack>
    </Sheet>
  )
}

export function CancelSheet({ number, onSubmit, ...sheet }: SheetProps & { number: string; onSubmit: (body: { reason: string }) => void }) {
  const copy = ordersCopy.cancelSheet
  const [reason, setReason] = useState('')
  const [missing, setMissing] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const error = missing ? copy.reasonMissing : sheet.problem?.fields.reason
  // The reason stays for the next time; the complaint about it does not.
  const close = () => {
    setMissing(false)
    sheet.onClose()
  }
  return (
    <Sheet
      {...sheet}
      onClose={close}
      title={copy.title}
      onSubmit={(event) => {
        event.preventDefault()
        if (!reason.trim()) {
          setMissing(true)
          input.current?.focus()
          return
        }
        onSubmit({ reason: reason.trim() })
      }}
      actions={
        <>
          <Button variant="outlined" onClick={close} disabled={sheet.sending}>
            {copy.close}
          </Button>
          <Button type="submit" variant="contained" color="error" disabled={sheet.sending} onClick={ignoreRepeatClick}>
            {sheet.sending ? copy.sending : copy.submit}
          </Button>
        </>
      }
    >
      <DialogContentText sx={{ color: 'text.primary', mb: 2, overflowWrap: 'anywhere' }}>{copy.body(number)}</DialogContentText>
      <TextField
        inputRef={input}
        label={copy.reason}
        value={reason}
        onChange={(event) => {
          setReason(event.target.value)
          setMissing(false)
        }}
        error={Boolean(error)}
        helperText={error ?? copy.reasonHint}
        required
        multiline
        minRows={3}
        maxRows={6}
        fullWidth
        sx={inputSx}
        slotProps={{ htmlInput: { maxLength: REASON_MAX } }}
      />
    </Sheet>
  )
}
