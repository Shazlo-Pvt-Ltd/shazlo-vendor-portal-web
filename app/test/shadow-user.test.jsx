import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import ShadowUserLoader from '../src/ShadowUserLoader'
import SwipePage from '../src/swipePage'

const SHADOW = 'https://api.shazlo.store/v1/auth/shadow'
const user = { user_id: 'user-1', preference_vector: [0.25, 0.75] }
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: vi.fn(async () => body) })

// The loader waits for the shadow-user answer, then plays its welcome animation for several
// seconds; these tests look only at what it stored, so they wait for the answer to be read.
async function mountLoader() {
  const view = render(<ShadowUserLoader />)
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  const response = await fetch.mock.results.at(-1).value
  await waitFor(() => expect(response.json).toHaveBeenCalled())
  // Let the handler run past the await on response.json().
  await new Promise((resolve) => setTimeout(resolve, 0))
  return view
}

describe('shadow user loader', () => {
  it.each([
    [429, { detail: 'Too many requests' }],
    [500, { detail: 'Internal error' }],
    [200, {}],
    [200, { user: { preference_vector: [] } }],
  ])('stores nothing when the endpoint answers %i with %j, and asks again on the next visit', async (status, body) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    fetch.mockResolvedValue(answer(status, body))
    const first = await mountLoader()
    expect(fetch.mock.calls[0][0]).toBe(SHADOW)
    expect(localStorage.getItem('shadow_user')).toBeNull()
    first.unmount()
    fetch.mockResolvedValue(answer(200, { user }))
    await mountLoader()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(JSON.parse(localStorage.getItem('shadow_user'))).toEqual(user)
  })

  it.each(['undefined', 'null', '{broken', '{}', '"user-1"'])('replaces the unusable stored value %j with a new shadow user', async (stored) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    localStorage.setItem('shadow_user', stored)
    fetch.mockResolvedValue(answer(200, { user }))
    await mountLoader()
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(localStorage.getItem('shadow_user'))).toEqual(user)
  })

  it('still opens the feed, which says it could not load, when the request fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.useFakeTimers()
    fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<ShadowUserLoader />)
    // The welcome animation runs for about 10 s before the feed replaces it.
    await act(() => vi.advanceTimersByTimeAsync(11_000))
    expect(screen.getByRole('alert').textContent).toMatch(/couldn.t load/i)
    expect(screen.queryByText('Welcome to Shazlo')).toBeNull()
    expect(localStorage.getItem('shadow_user')).toBeNull()
  })

  it('stores nothing when the answer is not JSON (a proxy error page), and asks again next time', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    fetch.mockResolvedValue({ ok: false, status: 502, json: vi.fn(async () => { throw new SyntaxError('Unexpected token <') }) })
    const first = await mountLoader()
    expect(localStorage.getItem('shadow_user')).toBeNull()
    first.unmount()
    fetch.mockResolvedValue(answer(200, { user }))
    await mountLoader()
    expect(JSON.parse(localStorage.getItem('shadow_user'))).toEqual(user)
  })

  it('keeps a stored shadow user without asking for another', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    localStorage.setItem('shadow_user', JSON.stringify(user))
    render(<ShadowUserLoader />)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(fetch).not.toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem('shadow_user'))).toEqual(user)
  })
})

describe('swipe feed', () => {
  it('shows an error instead of loading forever when there is no shadow user', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<SwipePage />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn.t load/i)
    expect(screen.queryByText('Curating your next favourite styles...')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    expect(logged).toHaveBeenCalled()
  })

  it('shows an error when the recommendations request fails', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('shadow_user', JSON.stringify(user))
    fetch.mockResolvedValue({ ok: false, status: 503 })
    render(<SwipePage />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn.t load/i)
    expect(fetch.mock.calls[0][0]).toBe('https://api.shazlo.store/v1/items/getinitial')
  })

  it('shows an error when the recommendations answer is not a list of cards', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('shadow_user', JSON.stringify(user))
    fetch.mockResolvedValue(answer(200, { detail: 'Not Found' }))
    render(<SwipePage />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn.t load/i)
  })

  it('shows an error for a stored shadow user left unreadable by an older version', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    localStorage.setItem('shadow_user', 'undefined')
    render(<SwipePage />)
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn.t load/i)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('still shows the loading message while the first cards are on their way', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    localStorage.setItem('shadow_user', JSON.stringify(user))
    fetch.mockReturnValue(new Promise(() => {}))
    render(<SwipePage />)
    expect(screen.getByText('Curating your next favourite styles...')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
