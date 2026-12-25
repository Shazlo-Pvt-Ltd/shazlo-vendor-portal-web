import { render } from '@testing-library/react'
import { expect, it } from 'vitest'
import { EventName } from './EventName'

it('a name too long for its column breaks after its dot, not before its last letter', () => {
  const { container } = render(<EventName name="brand_profile.published" />)
  expect(container).toHaveTextContent(/^brand_profile\.published$/)
  expect(container.querySelector('wbr')?.previousSibling).toHaveTextContent('brand_profile.')
  expect(container.querySelector('wbr')?.nextSibling).toHaveTextContent('published')
})
