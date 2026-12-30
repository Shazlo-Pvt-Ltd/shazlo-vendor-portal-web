import { z } from 'zod'
import type { Schemas } from '../../api/model'
import { brandCopy as copy } from '../../copy/brand'
import { visibleLine, visibleText } from '../../lib/visibleText'
import { safeHttpsUrl } from '../../security/safeUrl'
import { parseRupees } from '../../lib/rupees'

export type Profile = Schemas['BrandProfile']

// Returns and delivery moved to Store details (spec §5). The API still takes these two deprecated
// fields, so the form carries them through unchanged; nothing on the page edits them.
const RETURN_POLICIES = ['no_returns', '7_day', '14_day'] as const satisfies readonly Profile['return_policy'][]
const DISPATCH_TIMES = ['1_2_days', '2_3_days', '3_5_days', '5_7_days'] as const satisfies readonly Profile['dispatch_time'][]
/** Build 2's limit for what shoppers read, and vendor-api's for the rest (PUT /brand-profile). */
export const LIMITS = { story: 600, basedIn: 120, website: 500 } as const

/**
 * The cover's shape in the app (8:3, full width at the top of the brand page) and the size the
 * editor asks for. The preview and the editor's cover frame draw it from here, and the hint in
 * copy/brand.ts names the same numbers (BrandPreview.test.tsx checks they agree).
 */
export const COVER_SIZE = { width: 1600, height: 600 } as const
export const COVER_RATIO = `${COVER_SIZE.width} / ${COVER_SIZE.height}`
/** The smallest logo the editor asks for; the app shows it in a circle. */
export const LOGO_MIN_PX = 400

// Drafts may be incomplete (the server checks completeness on submit), but what is there must be well formed.
const WEBSITE = /^(?:(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}(?:\/\S*)?)?$/i
const HANDLE = /^[A-Za-z0-9._]{1,30}$/

/**
 * The Instagram handle (without `@`) from what a seller typed: `@kalki.studio`, `kalki.studio`,
 * `instagram.com/kalki.studio/` or `https://www.instagram.com/kalki.studio?igsh=x` (main's
 * features/brand/rules.ts). `''` for an empty box, `undefined` for something that cannot be a handle.
 */
export function normaliseInstagram(input: string): string | undefined {
  let text = input.trim()
  if (text === '') return ''
  const address = /^(?:https?:\/\/)?(?:www\.|m\.)?instagram\.com\/(.*)$/i.exec(text)
  if (address) text = (address[1] ?? '').split(/[/?#]/)[0] ?? ''
  text = text.replace(/^@/, '')
  return HANDLE.test(text) ? text : undefined
}

/** The address a website is saved as: vendor-api takes only https. */
export function savedWebsite(value: string): string {
  const text = value.trim()
  if (text === '') return ''
  return /^https?:\/\//i.test(text) ? text.replace(/^http:/i, 'https:') : `https://${text}`
}

/** The website as a link, or undefined when it is empty or not a web address. */
export function websiteHref(value: string): string | undefined {
  return value.trim() && WEBSITE.test(value.trim()) ? safeHttpsUrl(savedWebsite(value)) : undefined
}

/** The Instagram profile as a link, or undefined when there is no handle. */
export function instagramHref(value: string): string | undefined {
  const handle = normaliseInstagram(value)
  return handle ? `https://www.instagram.com/${handle}` : undefined
}

/** A price in paise, or null for an empty box or text that is not a price. */
function paiseOf(value: string): number | null {
  const price = parseRupees(value)
  return price.ok ? price.paise : null
}

// Empty is allowed in a draft; sending for review needs both (BrandEditor).
const price = z.string().refine((v) => {
  const parsed = parseRupees(v)
  return parsed.ok && parsed.paise !== 0
}, copy.errors.price)

export const PRICE_FIELDS = ['price_min', 'price_max'] as const

export const brandSchema = z.object({
  price_min: price,
  price_max: price,
  brand_name: z.string(),
  based_in: z.string().max(LIMITS.basedIn, copy.errors.basedIn),
  story: z.string().max(LIMITS.story, copy.errors.story),
  logo_url: z.string().nullable(),
  cover_url: z.string().nullable(),
  return_policy: z.enum(RETURN_POLICIES),
  dispatch_time: z.enum(DISPATCH_TIMES),
  instagram: z.string().refine((v) => normaliseInstagram(v) !== undefined, copy.errors.instagram),
  website: z
    .string()
    .regex(WEBSITE, copy.errors.website)
    .refine((v) => savedWebsite(v).length <= LIMITS.website, copy.errors.websiteLong),
}).refine(
  ({ price_min, price_max }) => {
    const low = paiseOf(price_min)
    const high = paiseOf(price_max)
    return !low || !high || high >= low
  },
  { message: copy.errors.priceOrder, path: ['price_max'] },
)

export type BrandValues = z.infer<typeof brandSchema>

// The fields a seller can change; brand_name is fixed (support changes it). The page has no tagline:
// vendor-api still has one, which the portal never shows and clears on save (adapters/brand.ts).
export const EDITABLE = ['logo_url', 'cover_url', 'based_in', 'story', 'price_min', 'price_max', 'instagram', 'website'] as const satisfies readonly (keyof Profile)[]
export type EditableField = (typeof EDITABLE)[number]

export const isEditableField = (key: string): key is EditableField => (EDITABLE as readonly string[]).includes(key)

// Fixed key order, so the autosave's JSON comparison does not depend on how the server ordered keys.
export function toValues(p: Profile): BrandValues {
  return {
    brand_name: p.brand_name,
    based_in: p.based_in,
    story: p.story,
    logo_url: p.logo_url,
    cover_url: p.cover_url,
    return_policy: p.return_policy,
    dispatch_time: p.dispatch_time,
    instagram: p.instagram,
    website: p.website,
    price_min: p.price_min,
    price_max: p.price_max,
  }
}

/** The values as they are saved: the Instagram name as `@handle`, however it was typed. Valid values only. */
export function forSaving(values: BrandValues): BrandValues {
  const handle = normaliseInstagram(values.instagram)
  return { ...values, based_in: visibleLine(values.based_in), story: visibleText(values.story), website: visibleLine(values.website), instagram: handle ? `@${handle}` : '', price_min: values.price_min.trim(), price_max: values.price_max.trim() }
}

export function emptyProfile(brandName: string): Profile {
  return { brand_name: brandName, based_in: '', story: '', logo_url: null, cover_url: null, return_policy: '7_day', dispatch_time: '2_3_days', instagram: '', website: '', price_min: '', price_max: '' }
}

function comparable(key: EditableField, value: string | null) {
  if (value === null) return value
  if (key === 'instagram') return normaliseInstagram(value) ?? value
  if (key === 'price_min' || key === 'price_max') return paiseOf(value) ?? value
  return value
}

// Fields whose current value differs from the live page. Nothing is "changed" before a page has gone live.
export function changedFields(values: BrandValues, live: Profile | null): ReadonlySet<EditableField> {
  if (!live) return new Set()
  return new Set(EDITABLE.filter((k) => comparable(k, values[k]) !== comparable(k, live[k])))
}

// "Ahmedabad, Gujarat" → "Ahmedabad" for the preview's location line.
export const cityOf = (basedIn: string) => basedIn.split(',')[0]?.trim() ?? ''

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase()
}
