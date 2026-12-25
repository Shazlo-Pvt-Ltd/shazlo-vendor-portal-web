import { Button, Dialog, DialogActions, DialogContent, DialogContentText, DialogTitle, Typography } from '@mui/material'
import { radius } from '@shazlo/ui'
import { useId } from 'react'
import { leaveCopy as copy } from '../copy/leave'

const paper = { paper: { sx: { borderRadius: `${radius.sheet}px`, maxWidth: 440 } } } as const
const UNSAVED: readonly string[] = [copy.body]

// Asked when the seller leaves with something not saved (useLeaveGuard). Staying is the main
// (yellow) button: it is the safe choice.
export function LeaveDialog({ open, title = copy.title, reasons = UNSAVED, onStay, onLeave }: { open: boolean; title?: string; reasons?: readonly string[]; onStay: () => void; onLeave: () => void }) {
  const titleId = useId()
  const bodyId = useId()
  return (
    <Dialog open={open} onClose={onStay} aria-labelledby={titleId} aria-describedby={bodyId} slotProps={paper}>
      <DialogTitle id={titleId} sx={{ typography: 'h2', pt: 3 }}>
        {title}
      </DialogTitle>
      <DialogContent>
        <DialogContentText id={bodyId} component="div" sx={{ color: 'text.primary' }}>
          {reasons.map((reason) => (
            <Typography key={reason} variant="body1">
              {reason}
            </Typography>
          ))}
          <Typography variant="body1" sx={{ mt: 1 }}>
            {copy.lost}
          </Typography>
        </DialogContentText>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 3, gap: 1 }}>
        <Button variant="text" onClick={onLeave}>
          {copy.leave}
        </Button>
        <Button variant="contained" onClick={onStay}>
          {copy.stay}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
