import { describe, expect, it } from 'vitest'
import { statusWords } from './status'

const product = (status: 'approved' | 'rejected' | 'archived' | 'draft', edit: { review?: boolean; sentBack?: boolean } = {}) => ({
  status,
  edit_in_review: edit.review ?? false,
  edit_sent_back: edit.sentBack ?? false,
})

describe('a product\u2019s status in words', () => {
  it('says changes were sent back only beside an approved product', () => {
    expect(statusWords(product('approved', { sentBack: true }), false)).toBe('Live \u00b7 Changes sent back')
    expect(statusWords(product('approved', { sentBack: true }), true)).toBe('Approved \u00b7 Changes sent back')
    expect(statusWords(product('rejected', { sentBack: true }), false)).toBe('Needs changes')
    expect(statusWords(product('archived', { sentBack: true }), false)).toBe('Archived')
    expect(statusWords(product('draft', { sentBack: true }), false)).toBe('Draft')
  })

  // A newer version waiting is what matters, whatever became of the one before it.
  it('puts a version in review ahead of an older refusal', () => {
    expect(statusWords(product('approved', { review: true, sentBack: true }), false)).toBe('Live \u00b7 Changes in review')
  })
})
