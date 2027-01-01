import { useMutation, type UseMutationOptions } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import { currentSessionOwner, holdSession, type SessionHold } from './session'

interface WriteOptions<TData, TVars> extends Pick<UseMutationOptions, 'gcTime' | 'mutationKey' | 'networkMode'> {
  /** With more than one step, call `hold.check()` before each later write, and `hold.isSame()` before touching the cache. */
  mutationFn: (vars: TVars, hold: SessionHold) => Promise<TData>
  onSuccess?: (data: TData) => void
  onSettled?: () => void
}

/**
 * `useMutation` for a signed-in seller's write. A sign-out does not stop a write under way, so its end
 * may come when someone else is signed in on the page: `onSuccess` and `onSettled`, which fill the
 * query cache, are then skipped. Nor does a screen that has gone (an autosave with one more edit
 * waiting) write for whoever signed in since.
 */
export function useWrite<TData, TVars = void>({ mutationFn, onSuccess, onSettled, ...options }: WriteOptions<TData, TVars>) {
  /** Whose session it was when the screen went; undefined while it is there. */
  const leftIn = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    leftIn.current = undefined
    return () => {
      leftIn.current = currentSessionOwner()
    }
  }, [])
  return useMutation({
    ...options,
    onMutate: () => holdSession(leftIn.current),
    mutationFn: async (vars: TVars) => {
      const hold = holdSession(leftIn.current)
      hold.check()
      return mutationFn(vars, hold)
    },
    onSuccess: (data, _vars, hold) => {
      if (hold.isSame()) onSuccess?.(data)
    },
    onSettled: (_data, _error, _vars, hold) => {
      if (hold?.isSame()) onSettled?.()
    },
  })
}
