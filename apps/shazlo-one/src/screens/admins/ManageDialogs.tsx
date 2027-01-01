import { zodResolver } from '@hookform/resolvers/zod'
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography, useMediaQuery, useTheme } from '@mui/material'
import { Banner, useSnackbar } from '@shazlo/ui'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useForm } from 'react-hook-form'
import { z } from 'zod'
import { useAppContext } from '../../api/context'
import { ApiError } from '../../api/http'
import { keys, temporaryPassword, useResetPassword, useRoles, useUpdateAdmin } from '../../api/queries'
import { adminsCopy } from '../../copy/admins'
import { fieldProps } from '../../lib/forms'
import { registerSensitiveReset } from '../../security/sensitiveState'
import { refusalOf, type Refusal, type Sent } from './refusals'
import { CopyRow, RoleChecklist, type Admin } from './shared'

const touch = { minHeight: { xs: 44, md: 36 } }

// A refusal in words; an admin that is gone means the list is out of date, so it is read again.
function useRefusal() {
  const qc = useQueryClient()
  return (error: unknown, sent?: Sent): Refusal => {
    const refusal = refusalOf(error, sent)
    if (refusal.staleList) void qc.invalidateQueries({ queryKey: keys.allAdmins })
    return refusal
  }
}

export type DialogKind = 'name' | 'roles' | 'reset' | 'deactivate'

/**
 * While `pending`, the dialog around this cannot be closed: what it asked for still happens, and its
 * answer (a new temporary password, a refusal) is shown only here.
 */
export function useHold(hold: (busy: boolean) => void, pending: boolean) {
  useEffect(() => {
    hold(pending)
    return () => hold(false)
  }, [hold, pending])
}

interface DialogProps {
  admin: Admin
  onClose: () => void
  hold: (busy: boolean) => void
}

const nameSchema = z.object({ display_name: z.string().trim().min(1, adminsCopy.inviteDialog.errors.nameRequired) })

function ChangeName({ admin, self, onClose, hold }: DialogProps & { self: boolean }) {
  const copy = adminsCopy.changeName
  const { session } = useAppContext()
  const update = useUpdateAdmin()
  const notify = useSnackbar()
  const refused = useRefusal()
  const [failure, setFailure] = useState<string | null>(null)
  const { register, handleSubmit, setError, formState } = useForm<z.infer<typeof nameSchema>>({
    resolver: zodResolver(nameSchema),
    defaultValues: { display_name: admin.display_name },
  })
  useHold(hold, update.isPending)

  const onSubmit = handleSubmit(async ({ display_name }) => {
    setFailure(null)
    try {
      await update.mutateAsync({ id: admin.id, display_name })
      // The sidebar and Home show the name the session holds.
      if (self) void session.renew()
      notify(copy.saved)
      onClose()
    } catch (e) {
      const message = e instanceof ApiError ? e.fields.display_name : undefined
      if (message) setError('display_name', { type: 'server', message }, { shouldFocus: true })
      else setFailure(refused(e).message)
    }
  })

  return (
    <Box component="form" noValidate onSubmit={onSubmit} sx={{ display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: 0 }}>
      <DialogTitle>{copy.title(admin.display_name)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2.5}>
          <Typography variant="body2" color="textSecondary">
            {copy.intro}
          </Typography>
          {failure && <Banner tone="error" title={failure} />}
          <TextField label={adminsCopy.inviteDialog.name} autoComplete="off" autoFocus {...fieldProps(register('display_name'), formState.errors.display_name)} />
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button variant="text" onClick={onClose} disabled={formState.isSubmitting} sx={touch}>
          {adminsCopy.cancel}
        </Button>
        <Button type="submit" variant="contained" disabled={formState.isSubmitting} sx={touch}>
          {formState.isSubmitting ? copy.submitting : copy.submit}
        </Button>
      </DialogActions>
    </Box>
  )
}

function EditRoles({ admin, self, onClose, hold }: DialogProps & { self: boolean }) {
  const copy = adminsCopy.editRoles
  const roles = useRoles()
  const update = useUpdateAdmin()
  const notify = useSnackbar()
  const [value, setValue] = useState(admin.roles)
  const [error, setError] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const firstRef = useRef<HTMLInputElement>(null)
  const refused = useRefusal()
  useHold(hold, update.isPending)

  async function save() {
    setFailure(null)
    if (value.length === 0) {
      setError(adminsCopy.inviteDialog.errors.rolesRequired)
      firstRef.current?.focus()
      return
    }
    try {
      await update.mutateAsync({ id: admin.id, roles: value })
      notify(copy.saved)
      onClose()
    } catch (e) {
      const refusal = refused(e, { roles: true })
      if (refusal.control === 'roles') {
        setError(refusal.message)
        firstRef.current?.focus()
      } else setFailure(refusal.message)
    }
  }

  return (
    <>
      <DialogTitle>{copy.title(admin.display_name)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2.5}>
          <Typography variant="body2" color="textSecondary">
            {copy.intro}
          </Typography>
          {failure && <Banner tone="error" title={failure} />}
          <RoleChecklist
            roles={roles.data}
            onRetry={roles.isError && !roles.isFetching ? () => void roles.refetch() : undefined}
            value={value}
            onChange={(next) => {
              setValue(next)
              if (next.length) setError(null)
            }}
            locked={self && admin.roles.includes('super_admin') ? 'super_admin' : undefined}
            lockedNote={copy.selfSuper}
            error={error ?? undefined}
            firstRef={firstRef}
          />
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button variant="text" onClick={onClose} disabled={update.isPending} sx={touch}>
          {adminsCopy.cancel}
        </Button>
        <Button variant="contained" onClick={() => void save()} disabled={update.isPending} sx={touch}>
          {update.isPending ? copy.submitting : copy.submit}
        </Button>
      </DialogActions>
    </>
  )
}

function ResetPassword({ admin, onClose, hold }: DialogProps) {
  const copy = adminsCopy.reset
  const reset = useResetPassword()
  const refused = useRefusal()
  const [password, setPassword] = useState<string | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  useHold(hold, reset.isPending)
  // The temporary password never outlives the session, here or in the mutation cache.
  useEffect(() => registerSensitiveReset(() => setPassword(null)), [])

  async function confirm() {
    setFailure(null)
    const next = temporaryPassword()
    try {
      await reset.mutateAsync({ id: admin.id, password: next })
      reset.reset()
      setPassword(next)
    } catch (e) {
      reset.reset()
      setFailure(refused(e).message)
    }
  }

  if (password)
    return (
      <>
        <DialogTitle>{copy.doneTitle(admin.display_name)}</DialogTitle>
        <DialogContent>
          <Typography variant="body1" color="textSecondary" sx={{ mb: 2 }}>
            {copy.doneBody}
          </Typography>
          <CopyRow label={adminsCopy.inviteDialog.email} value={admin.email} copyLabel={adminsCopy.inviteDialog.copyEmail} />
          <CopyRow label={adminsCopy.inviteDialog.password} value={password} copyLabel={adminsCopy.inviteDialog.copyPassword} />
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2.5 }}>
          <Button variant="contained" onClick={onClose} sx={touch}>
            {adminsCopy.done}
          </Button>
        </DialogActions>
      </>
    )

  return (
    <>
      <DialogTitle>{copy.title(admin.display_name)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography variant="body1" color="textSecondary">
            {copy.body}
          </Typography>
          {failure && <Banner tone="error" title={failure} />}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button variant="text" onClick={onClose} disabled={reset.isPending} sx={touch}>
          {adminsCopy.cancel}
        </Button>
        <Button variant="contained" onClick={() => void confirm()} disabled={reset.isPending} sx={touch}>
          {reset.isPending ? copy.submitting : copy.submit}
        </Button>
      </DialogActions>
    </>
  )
}

function Deactivate({ admin, onClose, hold }: DialogProps) {
  const copy = adminsCopy.deactivate
  const update = useUpdateAdmin()
  const notify = useSnackbar()
  const refused = useRefusal()
  const [failure, setFailure] = useState<string | null>(null)
  useHold(hold, update.isPending)

  async function confirm() {
    setFailure(null)
    try {
      await update.mutateAsync({ id: admin.id, is_active: false })
      notify(copy.done(admin.display_name))
      onClose()
    } catch (e) {
      setFailure(refused(e, { deactivate: true }).message)
    }
  }

  return (
    <>
      <DialogTitle>{copy.title(admin.display_name)}</DialogTitle>
      <DialogContent>
        <Stack spacing={2}>
          <Typography variant="body1" color="textSecondary">
            {copy.body}
          </Typography>
          {failure && <Banner tone="error" title={failure} />}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2.5 }}>
        <Button variant="text" onClick={onClose} disabled={update.isPending} sx={touch}>
          {adminsCopy.cancel}
        </Button>
        <Button variant="contained" onClick={() => void confirm()} disabled={update.isPending} sx={touch}>
          {update.isPending ? copy.submitting : copy.submit}
        </Button>
      </DialogActions>
    </>
  )
}

// One dialog host; it keeps the last admin while closing so the content does not blank mid-fade.
export function ManageDialog({ target, selfId, onClose, onExited }: { target: { kind: DialogKind; admin: Admin; open: boolean } | null; selfId: string | undefined; onClose: () => void; onExited: () => void }) {
  const theme = useTheme()
  const phone = useMediaQuery(theme.breakpoints.down('sm'), { noSsr: true })
  const [busy, hold] = useState(false)
  return (
    <Dialog open={Boolean(target?.open)} onClose={busy ? undefined : onClose} fullWidth fullScreen={phone} maxWidth="sm" slotProps={{ transition: { onExited } }}>
      {target?.kind === 'name' && <ChangeName admin={target.admin} self={target.admin.id === selfId} onClose={onClose} hold={hold} />}
      {target?.kind === 'roles' && <EditRoles admin={target.admin} self={target.admin.id === selfId} onClose={onClose} hold={hold} />}
      {target?.kind === 'reset' && <ResetPassword admin={target.admin} onClose={onClose} hold={hold} />}
      {target?.kind === 'deactivate' && <Deactivate admin={target.admin} onClose={onClose} hold={hold} />}
    </Dialog>
  )
}
