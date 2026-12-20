import { describe, expect, it } from 'vitest'
import type * as M from '../../../api/model'
import { vendorsCsv } from './csv'

const vendor: M.VendorSummary = {
  id: 'v1',
  brand_name: 'Kalki Studio',
  owner_name: 'Kiran Shah',
  email: 'kiran@kalkistudio.in',
  phone: '+919800000001',
  city: 'Ahmedabad',
  sells: 'women',
  status: 'approved',
  live_products: 18,
  since: '2026-10-01T00:00:00Z',
  commission_bps: 1200,
  commission: { state: 'agreed', agreed_bps: 1200, proposed_bps: null, note: null, updated_at: null },
}
const statusColumn = (csv: string) => csv.split('\r\n')[1]!.split(',')[6]

describe('the vendor list as CSV', () => {
  it('writes each vendor’s status as the list shows it', () => {
    expect(statusColumn(vendorsCsv([vendor]))).toBe('Approved')
  })

  it('writes a status the module does not know as it was sent, instead of failing the export', () => {
    expect(statusColumn(vendorsCsv([{ ...vendor, status: 'on_hold' as M.VendorStatus }]))).toBe('on_hold')
  })
})
