/**
 * More height to press for a small link or text button, on touch screens only: 8 px, so the 16 px of
 * a caption becomes the 24 px WCAG 2.2 asks for (2.5.8). The margin gives back what the padding
 * takes, so nothing around it moves. Spread it into `sx`. For a control that already sets its own
 * height, set that instead.
 */
export const roomToPress = { '@media (pointer: coarse)': { paddingBlock: '4px', marginBlock: '-4px' } } as const
