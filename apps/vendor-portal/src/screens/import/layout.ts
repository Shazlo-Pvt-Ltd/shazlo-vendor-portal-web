// Footer of every wizard step: the same gutter as the content, buttons spaced by gap. On phones they
// stack at full width, the main one on top.
export const actionsSx = {
  px: { xs: 2, sm: 3 },
  py: { xs: 1.5, sm: 2 },
  gap: { xs: 1, sm: 1.5 },
  flexWrap: { sm: 'wrap' },
  flexDirection: { xs: 'column-reverse', sm: 'row' },
  alignItems: { xs: 'stretch', sm: 'center' },
  '& > :not(style) ~ :not(style)': { ml: 0 },
  '& .MuiButton-root': { minHeight: { xs: 44, sm: 0 } },
} as const
