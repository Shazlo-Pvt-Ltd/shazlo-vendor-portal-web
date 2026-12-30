// @vitest-environment node
import { describe, expect, it } from 'vitest'
import {
  approve,
  checkChart,
  checkSection,
  CommissionRuleError,
  hasHiddenCharacters,
  lookupIfsc,
  looksBlank,
  maskedPayout,
  normaliseChart,
  normaliseDelivery,
  percentText,
  propose,
  readSection,
  rulesMessage,
  SEEDED_COMMISSION_RULES,
  sendBack,
  setRate,
  type CommissionRules,
  type Terms,
} from './storeRules'

// The mock's port of vendor-api's rules (PR #281), checked against the cases vendor-api's own tests
// use (services/vendor-api/tests/test_store_details_api.py, test_commission_rules.py,
// test_size_charts_api.py, test_break_265.py).

describe('text people type', () => {
  it('finds hidden and control characters, but lets joiners shape Indic scripts', () => {
    expect(hasHiddenCharacters('Kalki‮oidutS')).toBe(true)
    expect(hasHiddenCharacters('Kal​ki')).toBe(true)
    expect(hasHiddenCharacters('Kal\u0000ki')).toBe(true)
    expect(hasHiddenCharacters('क्‍ष')).toBe(false)
    expect(hasHiddenCharacters('Kalki Studio')).toBe(false)
  })

  it('finds text that only looks blank, not empty or all-space text', () => {
    expect(looksBlank('ㅤ')).toBe(true)
    expect(looksBlank(' ⠀ ')).toBe(true)
    expect(looksBlank('‍')).toBe(true)
    expect(looksBlank('')).toBe(false)
    expect(looksBlank('   ')).toBe(false)
    expect(looksBlank('Kiran')).toBe(false)
  })
})

describe('the request models', () => {
  it('refuse unknown fields, wrong types and hidden text where they are', () => {
    expect(readSection('payment', { cash: 'yes', upi: true, extra: 1 })).toEqual([
      { loc: ['body', 'extra'], msg: 'Extra inputs are not permitted', type: 'extra_forbidden' },
      { loc: ['body', 'cash'], msg: 'Input should be a valid boolean', type: 'bool_type' },
    ])
    expect(readSection('delivery', { mode: 'own', areas: { all_india: false, places: ['Surat', 'Pune​'] }, delivery_days: '2_3' })).toEqual([
      { loc: ['body', 'areas', 'places', 1], msg: 'Remove hidden or control characters from this text.', type: 'hidden_characters' },
    ])
    expect(readSection('contact', { name: 'ㅤ', phone: '1', email: 'a' })).toEqual([{ loc: ['body', 'name'], msg: 'This looks empty. Type the text itself.', type: 'blank_text' }])
    expect(readSection('brand', { sells: 'kids', city: 'Surat' })[0]).toMatchObject({ loc: ['body', 'sells'], type: 'literal_error', msg: "Input should be 'women', 'men' or 'both'" })
  })

  it('want the owner\'s password with a payout change, used as typed (#381), and none at sign-up', () => {
    const upi = { method: 'upi', upi_id: 'kalki@okhdfcbank' }
    const change = (body: unknown) => readSection('payout', body, { currentPassword: true })
    expect(change(upi)).toEqual([{ loc: ['body', 'current_password'], msg: 'Field required', type: 'missing' }])
    expect(change({ ...upi, current_password: '' })).toEqual([{ loc: ['body', 'current_password'], msg: 'String should have at least 1 character', type: 'string_too_short' }])
    expect(change({ ...upi, current_password: 'x'.repeat(129) })[0]).toMatchObject({ loc: ['body', 'current_password'], type: 'string_too_long' })
    expect(change({ ...upi, current_password: 7 })[0]).toMatchObject({ type: 'string_type' })
    // Spaces and any character are part of a password.
    expect(change({ ...upi, current_password: ' ajrakh\u200Bindigo ' })).toEqual([])
    expect(readSection('payout', upi)).toEqual([])
    expect(readSection('payout', { ...upi, current_password: 'x' })[0]).toMatchObject({ type: 'extra_forbidden' })
  })
})

describe('the section rules', () => {
  it('name each field with vendor-api\'s words', () => {
    expect(checkSection('brand', { sells: 'women', city: 'A' })).toEqual({ city: 'Enter the city or area you ship from.' })
    expect(checkSection('delivery', { mode: 'shazlo', pickup_address: { line1: ' ', area: 'x', city: 'y', pin: '012345' } })).toEqual({
      'pickup_address.line1': 'Enter the address.',
      'pickup_address.pin': 'Enter a 6-digit PIN code.',
    })
    expect(checkSection('delivery', { mode: 'own', areas: { all_india: false, places: ['01234'] } })).toEqual({
      'areas.places': 'A PIN code has 6 digits and does not start with 0.',
      delivery_days: 'Choose how long delivery takes.',
    })
    expect(checkSection('payment', { cash: false, upi: false })).toEqual({ pay_on_delivery: 'Choose at least one way to pay on delivery.' })
    expect(checkSection('payout', { method: 'upi', upi_id: 'kalki@okhdfcbank', ifsc: 'HDFC0001234' })).toEqual({ ifsc: 'Send bank details only with the bank method.' })
  })

  it('let a payout use a bank that is not listed', () => {
    expect(checkSection('payout', { method: 'bank', holder_name: 'Kalki', account_number: '123456789042', ifsc: 'ZZZZ0001234' })).toEqual({})
  })

  it('normalise places like vendor-api: PIN codes without spaces, no repeats', () => {
    expect(normaliseDelivery({ mode: 'own', areas: { all_india: false, places: ['Ahmedabad', '380 009', 'Ahmedabad'] }, delivery_days: '2_3' })).toEqual({
      mode: 'own',
      areas: { all_india: false, places: ['Ahmedabad', '380009'] },
      delivery_days: '2_3',
    })
  })
})

describe('payouts and the IFSC directory', () => {
  it('mask a payout: the bank (null when unlisted) and the last four digits, or ka•••@handle', () => {
    expect(maskedPayout({ method: 'bank', holder_name: 'Kalki', account_number: '50100123454821', ifsc: 'HDFC0001234' })).toEqual({ method: 'bank', holder_name: 'Kalki', bank_name: 'HDFC Bank', account_last4: '4821', ifsc: 'HDFC0001234' })
    expect(maskedPayout({ method: 'bank', holder_name: 'Kalki', account_number: '123456789042', ifsc: 'ZZZZ0001234' })).toMatchObject({ bank_name: null })
    expect(maskedPayout({ method: 'upi', upi_id: 'kalki.studio@okhdfcbank' })).toEqual({ method: 'upi', upi_id: 'ka•••@okhdfcbank' })
  })

  it('look up a bank by its code, with no branch; a malformed code throws', () => {
    expect(lookupIfsc('hdfc 0001234')).toEqual({ ifsc: 'HDFC0001234', bank: 'HDFC Bank', branch: null })
    expect(lookupIfsc('ZZZZ0001234')).toBeNull()
    expect(() => lookupIfsc('ſBIN0001234')).toThrow(RangeError)
  })
})

describe('the commission state machine', () => {
  const notSet: Terms = { state: 'not_set', agreed_bps: null, proposed_bps: null, note: null }
  const rules = SEEDED_COMMISSION_RULES

  it('keeps the agreed rate while a new one waits, and approves only what the reviewer saw', () => {
    const agreed = setRate(notSet, 1200, null, rules)
    const waiting = propose(agreed, 1000, rules)
    expect(waiting).toEqual({ state: 'proposed', agreed_bps: 1200, proposed_bps: 1000, note: null })
    expect(() => approve(waiting, 900, rules)).toThrow(expect.objectContaining({ status: 409, code: 'commission_changed' }))
    expect(approve(waiting, 1000, rules)).toEqual({ state: 'agreed', agreed_bps: 1000, proposed_bps: null, note: null })
  })

  it('refuses the rate already agreed, out-of-range rates and short notes', () => {
    expect(() => propose(setRate(notSet, 1200, null, rules), 1200, rules)).toThrow(expect.objectContaining({ status: 422, code: 'same_as_agreed', field: 'rate_bps' }))
    expect(() => propose(notSet, 4001, rules)).toThrow(expect.objectContaining({ code: 'rate_range' }))
    expect(() => sendBack(propose(notSet, 800, rules), 'too short')).toThrow(expect.objectContaining({ code: 'note_length', field: 'note' }))
    expect(() => sendBack(notSet, 'A long enough note.')).toThrow(CommissionRuleError)
    expect(sendBack(propose(notSet, 800, rules), '  We can do 10% instead.  ')).toEqual({ state: 'sent_back', agreed_bps: null, proposed_bps: 800, note: 'We can do 10% instead.' })
  })

  it('follows the rules in the database, with vendor-api\'s messages (issue 351)', () => {
    const oneDecimalTo30: CommissionRules = { max_bps: 3000, step_bps: 10 }
    const message = 'Enter a commission from 0% to 30%, with up to 1 decimal.'
    expect(() => propose(notSet, 1225, oneDecimalTo30)).toThrow(expect.objectContaining({ status: 422, code: 'rate_precision', field: 'rate_bps', message }))
    expect(() => setRate(notSet, 3010, null, oneDecimalTo30)).toThrow(expect.objectContaining({ code: 'rate_range', field: 'commission_bps', message }))
    expect(propose(notSet, 1250, oneDecimalTo30).proposed_bps).toBe(1250)
    expect(rulesMessage(SEEDED_COMMISSION_RULES)).toBe('Enter a commission from 0% to 40%, with up to 2 decimals.')
    expect(rulesMessage({ max_bps: 2500, step_bps: 100 })).toBe('Enter a commission from 0% to 25%, in whole numbers.')
    expect(rulesMessage({ max_bps: 3750, step_bps: 10 })).toBe('Enter a commission from 0% to 37.5%, with up to 1 decimal.')
    expect(percentText(1225)).toBe('12.25%')
    expect(percentText(5)).toBe('0.05%')
  })

  it('refuses to agree a proposal the rules no longer allow, and keeps a stored rate they forbid', () => {
    const waiting = propose(notSet, 1225, rules)
    expect(() => approve(waiting, 1225, { max_bps: 4000, step_bps: 10 })).toThrow(expect.objectContaining({ status: 422, code: 'rate_precision', field: 'proposed_bps' }))
    const agreed = setRate(notSet, 3500, null, rules)
    expect(propose(agreed, 2000, { max_bps: 3000, step_bps: 10 })).toMatchObject({ agreed_bps: 3500, proposed_bps: 2000 })
  })
})

describe('size charts', () => {
  it('take the group\'s sizes and measurements in whole tenths up to 300 cm', () => {
    expect(checkChart('dresses', { M: { bust: 91.5, waist: null } })).toEqual({})
    expect(checkChart('dresses', { M: { bust: 91.55 }, L: { bust: 301 }, S: { bust: 1e-12 } })).toEqual({
      'measurements.M.bust': 'Enter centimetres above 0 and up to 300, with at most one decimal place.',
      'measurements.L.bust': 'Enter centimetres above 0 and up to 300, with at most one decimal place.',
      'measurements.S.bust': 'Enter centimetres above 0 and up to 300, with at most one decimal place.',
    })
    expect(checkChart('tops', { 32: { chest: 80 } })).toEqual({ 'measurements.32': 'This size is not used for this kind of product.' })
    expect(checkChart('bottoms', { 32: { waist: 80 } })).toEqual({})
    expect(checkChart('tops', { M: 'big' })).toEqual({ 'measurements.M': 'Give the measurements of this size.' })
  })

  it('come back with every measurement of the group, in size order, blank sizes dropped', () => {
    expect(normaliseChart('dresses', { L: { bust: 96.0000000001 }, S: { waist: 72 }, M: { bust: null } })).toEqual({
      S: { bust: null, waist: 72, hip: null, length: null },
      L: { bust: 96, waist: null, hip: null, length: null },
    })
  })
})
