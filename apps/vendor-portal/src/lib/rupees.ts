// Rupees as a seller types and reads them; the API keeps integer paise.
const amount = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 2 })

export function rupeesText(paise: number | null | undefined): string {
  return paise == null ? '' : amount.format(paise / 100)
}

// "2,499", "2499", "₹ 2,499.50" → paise. Empty is null; anything else is not a price.
export function parseRupees(text: string): { ok: true; paise: number | null } | { ok: false } {
  const clean = text.replace(/[₹,\s]/g, '')
  if (!clean) return { ok: true, paise: null }
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(clean)) return { ok: false }
  return { ok: true, paise: Math.round(Number(clean) * 100) }
}
