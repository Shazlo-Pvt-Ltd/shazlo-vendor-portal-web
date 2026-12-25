import { Box } from '@mui/material'
import { brand, neutral, radius } from '@shazlo/ui'
import { formatCount } from '../lib/format'
import { focusRing } from './rows'

const ARROW = 40

// A row of tabs: a rule under it and a brown indicator under the chosen tab. The arrows lie over the
// row's ends and take no room, so the first tab starts at the page's edge, and the row keeps its width
// as they come and go: MUI takes a row that changes width back to its chosen tab, away from where a
// swipe left it. The scroll padding keeps a chosen tab clear of them.
export const tabsSx = {
  position: 'relative',
  borderBottom: `1px solid ${neutral.line}`,
  minHeight: 44,
  '& .MuiTabs-indicator': { bgcolor: brand.brown },
  '& .MuiTabs-scroller': { scrollPaddingInline: `${ARROW}px` },
  '& .MuiTabs-scrollButtons': {
    position: 'absolute',
    top: 0,
    bottom: 0,
    zIndex: 1,
    width: ARROW,
    // Solid: MUI's 80% lets the tab under an arrow show through.
    opacity: 1,
    bgcolor: neutral.canvas,
    '&:first-of-type': { left: 0 },
    '&:last-of-type': { right: 0 },
    '&.Mui-disabled': { visibility: 'hidden' },
  },
} as const

// Each tab looks pressable: a pointer, and on hover a tint, ink text and a faint underline where
// the indicator would go; keyboard focus rings the tab inside the scroller, so it is never clipped.
export const tabSx = {
  minHeight: 44,
  px: 2,
  color: 'text.secondary',
  cursor: 'pointer',
  borderRadius: `${radius.control}px ${radius.control}px 0 0`,
  transition: 'background-color 120ms, color 120ms, box-shadow 120ms',
  '@media (hover: hover)': {
    '&:hover:not(.Mui-selected)': { bgcolor: 'action.hover', color: neutral.ink, boxShadow: `inset 0 -2px 0 ${neutral.lineStrong}` },
  },
  '&.Mui-selected': { color: neutral.ink },
  '&.Mui-focusVisible': focusRing,
} as const

// A tab's name and, once known, how many it holds.
export function TabLabel({ text, count }: { text: string; count?: number }) {
  return (
    <span>
      {text}
      {count != null && (
        <>
          {' '}
          <Box component="span" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums', ml: 0.25 }}>
            {formatCount(count)}
          </Box>
        </>
      )}
    </span>
  )
}
