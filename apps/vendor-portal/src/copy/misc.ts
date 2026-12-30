// Copy for Help & support. Each answer says only what the portal does today: change it with the
// behaviour it describes. No reply time until the team confirms one (docs/decisions, issue 452).
import { MAX_EXTRA_PHOTOS, NAMED_PHOTO_ANGLES, TRYON_REQUIRED } from '../lib/catalog'
import { catalogCopy } from './catalog'

const named = NAMED_PHOTO_ANGLES.map((a) => catalogCopy.photoSlots[a].toLowerCase())

export const helpCopy = {
  title: 'Help & support',
  subtitle: 'Answers about reviews, photos, commission and payouts.',
  questionsTitle: 'Common questions',

  reviewTime: {
    question: 'How long does review take?',
    answer: 'Usually within 24 hours, for a product or your brand page.',
  },
  sentBack: {
    question: 'Why was my item sent back?',
    answer: 'The reason is on the product or brand page, and in Review status. Change what our team asked for, then send it again.',
  },
  photos: {
    question: 'What photos do I need for a product?',
    answer: `${named.length} product photos: ${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}. Also ${TRYON_REQUIRED} try-on photos of real people wearing it. You can add up to ${MAX_EXTRA_PHOTOS} extra photos. If an iPhone photo will not open, save it as a JPG.`,
  },
  commission: {
    question: 'How is commission set?',
    answer: 'There is no standard rate: each brand agrees its own. The account owner can propose a rate, and it applies once Shazlo agrees it. Store details shows yours.',
    link: 'See your commission',
  },
  paid: {
    question: 'How am I paid?',
    owner: 'Add your bank account or UPI ID in Payouts. That is where we send the money from your sales. You need one saved before you can add products.',
    staff: 'We send the money from your sales to the bank account or UPI ID saved for your store. Only the account owner can add or change them.',
  },

  links: { review: 'Open Review status', products: 'Open Products', payouts: 'Open Payouts' },

  contact: {
    title: 'Still stuck?',
    body: 'Write to us at this address.',
    email: 'Send an email',
    copy: 'Copy address',
    copied: 'Address copied',
    copyFailed: 'We could not copy it. Select the address and copy it.',
  },
} as const
