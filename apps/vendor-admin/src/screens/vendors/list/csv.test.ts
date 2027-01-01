import { describe, expect, it } from 'vitest'
import type * as M from '../../../api/model'
import { vendorsCsv } from './csv'

const vendor: M.VendorSummary = {
  id: 'v1',
  brand_name: 'Kalki Studio',
  owner_name: 'Kiran Shah',
  email: 'kiran@kalkistudio.in',
  owner_email_verified: true,
  phone: '+919800000001',
  city: 'Ahmedabad',
  sells: 'women',
  status: 'approved',
  live_products: 18,
  since: '2026-10-01T00:00:00Z',
  commission_bps: 1200,
  commission: { state: 'agreed', agreed_bps: 1200, proposed_bps: null, note: null, updated_at: null, rules: { max_bps: 4000, decimals: 2 } },
}
const column = (n: number) => (csv: string) => csv.split('\r\n')[1]!.split(',')[n]
const sellsColumn = column(5)
const statusColumn = column(6)

describe('the vendor list as CSV', () => {
  // A spreadsheet runs a field that starts like a formula, also behind a tab or a line break.
  it.each(['=', '+', '-', '@', '\t=', '\r=', '\n='])('keeps a brand name starting %j as text', (start) => {
    const csv = vendorsCsv([{ ...vendor, brand_name: `${start}HYPERLINK(1)` }])
    const row = csv.slice(csv.indexOf('\r\n') + 2)
    expect(row.startsWith(`'${start}`) || row.startsWith(`"'${start}`)).toBe(true)
  })

  it('writes each vendor’s status as the list shows it', () => {
    expect(statusColumn(vendorsCsv([vendor]))).toBe('Approved')
  })

  it('writes a status the module does not know as it was sent, instead of failing the export', () => {
    expect(statusColumn(vendorsCsv([{ ...vendor, status: 'on_hold' as M.VendorStatus }]))).toBe('on_hold')
  })

  it('writes what a vendor sells, and a value the module does not know as it was sent, never "undefined"', () => {
    expect(sellsColumn(vendorsCsv([vendor]))).toBe('Women')
    expect(sellsColumn(vendorsCsv([{ ...vendor, sells: 'kids' as M.Sells }]))).toBe('kids')
    expect(sellsColumn(vendorsCsv([{ ...vendor, sells: 'toString' as M.Sells }]))).toBe('toString')
  })
})
