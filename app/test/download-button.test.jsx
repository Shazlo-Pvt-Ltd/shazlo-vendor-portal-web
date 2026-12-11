import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import Button from '../src/components/Button'

describe('Download App button', () => {
  it('links to the Play Store listing, not a sideloaded APK', () => {
    render(<Button />)
    const link = screen.getByRole('link', { name: /download app/i })
    expect(link.getAttribute('href')).toBe('https://play.google.com/store/apps/details?id=com.shazlo.mobile')
    expect(link.hasAttribute('download')).toBe(false)
    expect(link.getAttribute('rel')).toContain('noopener')
  })
})
