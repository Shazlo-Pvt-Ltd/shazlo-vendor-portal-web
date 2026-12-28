import { Box, Stack, Typography } from '@mui/material'
import { brand, fontFamily, neutral, status } from '@shazlo/ui'
import { Clock, ImageOff, MapPin, RotateCcw, type LucideIcon } from 'lucide-react'
import { useId, type ReactNode } from 'react'
import type * as M from '../../api/model'
import { Picture } from '../../components/Picture'
import { reviewCopy } from '../../copy/review'

const copy = reviewCopy.brand
type Profile = M.BrandProfile

export const cityOf = (basedIn: string) => basedIn.split(',')[0]!.trim()
export const returnsLabel = (code: string) => copy.returnPolicies[code] ?? code
export const dispatchLabel = (code: string) => copy.dispatchTimes[code] ?? code

function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w.charAt(0).toUpperCase())
    .join('')
}

function Meta({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, typography: 'caption' }}>
      <Icon size={14} strokeWidth={1.5} aria-hidden="true" />
      {children}
    </Box>
  )
}

// The brand page as shoppers see it in the Shazlo app, in a phone frame, under a labelled heading.
export function PhonePreview({ heading, brandName, profile, note }: { heading: string; brandName: string; profile: Profile; note?: string }) {
  const id = useId()
  const city = cityOf(profile.based_in)
  return (
    <Box component="section" aria-labelledby={id} sx={{ minWidth: 0 }}>
      <Typography id={id} variant="h3" component="h3" sx={{ mb: 1.5, textAlign: 'center' }}>
        {heading}
      </Typography>
      <Box sx={{ width: 300, maxWidth: '100%', mx: 'auto', border: `6px solid ${neutral.lineStrong}`, borderRadius: '28px', bgcolor: neutral.surface, overflow: 'hidden' }}>
        <Box aria-hidden="true" sx={{ height: 22, display: 'grid', placeItems: 'center' }}>
          <Box sx={{ width: 64, height: 5, borderRadius: 3, bgcolor: neutral.line }} />
        </Box>
        <Box sx={{ pb: 2.5 }}>
          <Box sx={{ aspectRatio: '8 / 3', bgcolor: neutral.placeholder }}>
            {profile.cover_url && (
              <Picture
                src={profile.cover_url}
                alt={copy.preview.cover}
                sx={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                fallback={
                  <Typography variant="body2" sx={{ height: '100%', display: 'grid', placeItems: 'center', px: 2, textAlign: 'center', color: status.error }}>
                    {copy.imageFailed(copy.fields.cover_url)}
                  </Typography>
                }
              />
            )}
          </Box>
          <Box sx={{ px: 2, mt: '-28px' }}>
            {/* Positioned, so the logo paints over the cover photo it overlaps. */}
            <Box sx={{ position: 'relative', width: 56, height: 56, borderRadius: '50%', overflow: 'hidden', display: 'grid', placeItems: 'center', bgcolor: brand.cream, color: brand.brown, border: `3px solid ${neutral.surface}` }}>
              {profile.logo_url ? (
                <Picture
                  src={profile.logo_url}
                  alt=""
                  sx={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
                  fallback={
                    <Box component="span" role="img" aria-label={copy.imageFailed(copy.fields.logo_url)} sx={{ display: 'flex', color: status.error }}>
                      <ImageOff size={20} strokeWidth={1.5} aria-hidden="true" />
                    </Box>
                  }
                />
              ) : (
                <Box component="span" aria-hidden="true" sx={{ fontFamily: fontFamily.display, fontSize: 18, lineHeight: 1 }}>
                  {initials(brandName)}
                </Box>
              )}
            </Box>
            <Typography component="p" sx={{ fontFamily: fontFamily.display, fontSize: '1.375rem', lineHeight: 1.2, letterSpacing: '-0.2px', mt: 1, overflowWrap: 'anywhere' }}>
              {brandName}
            </Typography>
            {profile.tagline && (
              <Typography variant="body2" color="textSecondary" sx={{ mt: 0.5, overflowWrap: 'anywhere' }}>
                {profile.tagline}
              </Typography>
            )}
            <Stack direction="row" sx={{ flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.5, mt: 1.5, color: brand.brown }}>
              {city && <Meta icon={MapPin}>{city}</Meta>}
              {profile.dispatch_time && <Meta icon={Clock}>{dispatchLabel(profile.dispatch_time)}</Meta>}
              {profile.return_policy && <Meta icon={RotateCcw}>{returnsLabel(profile.return_policy)}</Meta>}
            </Stack>
            {profile.story && (
              <Typography variant="body2" sx={{ mt: 1.5, whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>
                {profile.story}
              </Typography>
            )}
          </Box>
        </Box>
      </Box>
      {note && (
        <Typography variant="caption" color="textSecondary" component="p" sx={{ textAlign: 'center', mt: 1.5 }}>
          {note}
        </Typography>
      )}
    </Box>
  )
}
