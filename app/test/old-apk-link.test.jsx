import { configureStore } from '@reduxjs/toolkit'
import { render, screen } from '@testing-library/react'
import { Provider } from 'react-redux'
import { expect, it, vi } from 'vitest'
import App from '../src/App'
import authReducer from '../src/state'

vi.mock('../src/Home_v2', () => ({ default: () => <p>home page</p> }))
vi.mock('@vercel/analytics/react', () => ({ Analytics: () => null }))

// The APK is gone, but links to it were shared; the host answers them with the app, which had no
// route for that address and showed nothing.
it('shows the home page for an old /app-release.apk link', async () => {
  window.history.pushState({}, '', '/app-release.apk')
  render(
    <Provider store={configureStore({ reducer: authReducer })}>
      <App />
    </Provider>,
  )
  expect(await screen.findByText('home page')).toBeInTheDocument()
  expect(window.location.pathname).toBe('/')
})
