import { expect, it } from 'vitest'
import { queueCopy } from './queue'

it('groups large counts under the queue figure as in the figure itself', () => {
  expect(queueCopy.figures.waitingBaseline(1200, 40, 125_000)).toBe('Products 1,200 · Brand pages 40 · Applications 1,25,000')
})
