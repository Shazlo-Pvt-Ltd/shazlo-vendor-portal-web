// Rupees as an admin types them, to paise. Digits with at most two decimals and nothing else: a
// comma, a sign or an exponent could be read as another amount, so they are refused.
export function toPaise(typed: string): number | null {
  const text = typed.trim()
  return /^\d{1,10}(\.\d{1,2})?$/.test(text) ? Math.round(Number(text) * 100) : null
}

// What an amount field starts with: "1050", "499.50".
export const rupeeText = (paise: number) => (paise % 100 === 0 ? String(paise / 100) : (paise / 100).toFixed(2))
