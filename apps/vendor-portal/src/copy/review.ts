// Copy for V-09 Review status. One module per screen keeps a later Hindi translation in one place.
import { formatCount } from '../lib/format'
import { decisionWords, sellerStatus } from './status'

const hours = (h: number) => (h === 0 ? 'less than an hour' : h === 1 ? '1 hour' : `${formatCount(h)} hours`)

export const reviewCopy = {
  title: 'Review status',
  subtitle: 'Everything you have sent to the Shazlo review team, and what they decided.',
  retry: 'Try again',
  addProduct: 'Add product',

  tabsLabel: 'Show review items',
  tabs: { all: 'All', waiting: sellerStatus.inReview, rejected: decisionWords.rejected, approved: decisionWords.approved },

  queue: 'Most items are reviewed within 24 hours.',
  oldest: (h: number) => `Your oldest waiting item has been in the queue for ${hours(h)}.`,

  loading: 'Loading review items',
  older: 'Show older items',
  olderLoading: 'Loading older items…',
  error: 'Your review items did not load. Check your connection and try again.',

  waiting: {
    title: sellerStatus.inReview,
    count: (n: number) => `${formatCount(n)} item${n === 1 ? '' : 's'}`,
    submitted: (when: string, waited: string) => `Submitted ${when} · waiting ${waited}`,
    submittedEdit: (day: string) => `Submitted ${day} · the live version stays in the app`,
    emptyTitle: 'Nothing in review',
    emptyBody: 'Items you submit show up here.',
  },

  kind: {
    product: 'Product',
    productEdit: 'Edit to a live product',
    brand: 'Brand page',
    brandEdit: 'Edit to your live brand page',
  },

  // Main's marker and announcements (features/submissions), in Build 2's words.
  newSince: 'New since your last visit',
  announce: {
    updated: (changes: string) => `Status updated. ${changes}`,
    change: (title: string, state: string) => `${title}: ${state}.`,
    states: { waiting: 'in review', rejected: 'needs changes', approved: 'live' },
    approvedHeld: 'approved',
  },

  decided: {
    title: 'Recently decided',
    sentBack: (when: string) => `Sent back ${when}`,
    live: (day: string) => `Approved ${day} · live in the app`,
    // The seller's own application is still in review: nothing of theirs is in the app yet.
    held: (day: string) => `Approved ${day} · goes live once your account is approved`,
    publishing: (day: string) => `Approved ${day} · publishing to the app`,
    reason: (text: string) => `“${text}”`,
    fix: 'Fix and resubmit',
    fixLabel: (title: string) => `Fix and resubmit ${title}`,
    noReason: 'No reason was given. Write to partners@shazlo.store if it is not clear what to change.',
    superseded: 'You sent a newer version after this one.',
    liveUnchanged: 'The live version is unchanged: shoppers still see it.',
    emptyTitle: 'No decisions yet',
    emptyBody: 'Most items are reviewed within 24 hours. Decisions show up here.',
    emptyRejectedTitle: 'Nothing sent back',
    emptyRejectedBody: 'If the review team needs changes, the item shows up here with the reason.',
    emptyApprovedTitle: 'Nothing approved yet',
    emptyApprovedBody: 'Approved items go live in the app within minutes and show up here.',
    emptyApprovedHeldBody: 'Approved items show up here. They go live once your account is approved.',
  },

  nothing: {
    title: 'Nothing sent for review yet',
    body: 'Submit a product or your brand page and follow its review here.',
    tip: 'Most items are reviewed within a day',
  },

  how: {
    title: 'How review works',
    steps: [
      { title: 'Submitted', body: 'Your item joins the queue. You can still see it, but not edit it.' },
      { title: 'Reviewed', body: 'Usually within 24 hours, by the Shazlo team.' },
      { title: 'Live or sent back', body: 'Live items appear in the app within minutes. If something needs changes, we say why.' },
    ],
    heldStep: { title: 'Approved or sent back', body: 'Approved items go live once your account is approved. If something needs changes, we say why.' },
    checksTitle: 'What we check',
    checks: ['Front, back and close-up photos', 'Price matches the tag (MRP)', 'Category and fabric are right', 'Nothing on the prohibited list'],
  },
} as const
