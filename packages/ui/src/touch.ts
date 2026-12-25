/**
 * More height to press for a small link or text button, on anything with a touch screen (a phone with a
 * mouse, a laptop that can be touched): 10 px, so a caption's 15 or 16 px reach the 24 px WCAG 2.2
 * asks for (2.5.8). The margin gives back what the padding
 * takes, so nothing around it moves. Spread it into `sx`. For a control that already sets its own
 * height, set that instead.
 */
export const roomToPress = { '@media (any-pointer: coarse)': { paddingBlock: '5px', marginBlock: '-5px' } } as const
