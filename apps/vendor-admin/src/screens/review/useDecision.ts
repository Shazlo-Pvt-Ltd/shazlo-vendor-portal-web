import type { UseMutationResult } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { ApiError } from '../../api/http'
import type * as M from '../../api/model'
import { useOneAtATime } from '../../components/press'
import { useRuntime } from '../../runtime/runtime'

export type Outcome = { decision: M.Decision['decision']; next: M.ReviewRef | null }

const messageOf = (error: unknown) => (error instanceof ApiError ? error.message : 'Something went wrong on our side. Try again in a moment.')

// A 409 means the review is not as shown, except when the vendor is suspended or rejected: the review
// still waits, and the server's words say what to do.
const isConflict = (error: unknown) => error instanceof ApiError && error.status === 409 && error.code !== 'vendor_not_active'

// Runs approve and send back for a review page: remembers the outcome for the page's banner, tells the
// shell with a toast, and turns a 409 (someone else decided first) into a reload of the decided state.
export function useDecision({
  approve,
  reject,
  reload,
  toasts,
}: {
  approve: UseMutationResult<M.Decision, Error, void>
  reject: UseMutationResult<M.Decision, Error, M.RejectBody>
  reload: () => void
  toasts: { approved: string; sentBack: string }
}) {
  const { toast } = useRuntime()
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [conflict, setConflict] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  // Counts the decisions that were refused, so the page can bring each answer into view.
  const [refusals, setRefusals] = useState(0)
  // Set while an approval is out: a second click that lands before the button redraws sends nothing.
  const busy = useRef(false)

  const onConflict = () => {
    setConflict(true)
    setRefusals((n) => n + 1)
    reload()
  }

  const runApprove = () => {
    if (busy.current) return
    busy.current = true
    setFailure(null)
    approve.mutate(undefined, {
      onSuccess: (d) => {
        setOutcome({ decision: 'approved', next: d.next })
        toast('success', toasts.approved)
      },
      onError: (error) => {
        if (isConflict(error)) onConflict()
        else {
          setFailure(messageOf(error))
          setRefusals((n) => n + 1)
        }
      },
      onSettled: () => {
        busy.current = false
      },
    })
  }

  // Resolves when the dialog can close; throws field errors and other failures back to the dialog.
  const sendBack = useOneAtATime(async (body: M.RejectBody) => {
    setFailure(null)
    try {
      const d = await reject.mutateAsync(body)
      setOutcome({ decision: 'rejected', next: d.next })
      toast('success', toasts.sentBack)
    } catch (error) {
      if (isConflict(error)) return onConflict()
      throw error
    }
  })

  return { outcome, conflict, failure, refusals, approving: approve.isPending, approve: runApprove, sendBack }
}
