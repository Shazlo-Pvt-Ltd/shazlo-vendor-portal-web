/**
 * More height to press for a small link or text button: 10 px, so a caption's 15 or 16 px reach the
 * 24 px WCAG 2.2 asks for with any pointer (2.5.8). Not only where CSS reports a touch screen: some
 * Android phones report none. The margin gives back what the padding
 * takes, so nothing around it moves. Spread it into `sx`. For a control that already sets its own
 * height, set that instead.
 */
export const roomToPress = { paddingBlock: '5px', marginBlock: '-5px' } as const
