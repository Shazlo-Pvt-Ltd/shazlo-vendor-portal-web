import { renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useOneAtATime } from './press'

describe('useOneAtATime', () => {
  it('sends once while a request is out, and again once it has failed or worked', async () => {
    const send = vi.fn<() => Promise<string>>().mockRejectedValueOnce(new Error('no connection')).mockResolvedValue('done')
    const { result } = renderHook(() => useOneAtATime(send))

    const first = result.current()
    expect(result.current()).toBe(first)
    await expect(first).rejects.toThrow('no connection')

    // A failure must not leave the button dead: the next press is a new request.
    await expect(result.current()).resolves.toBe('done')
    await expect(result.current()).resolves.toBe('done')
    expect(send).toHaveBeenCalledTimes(3)
  })
})
