// Copy for the store details (spec §5): the topic forms that sign-up (V-02) and Store details share,
// the Store details summary and edit pages, and the commission card (spec §6). Option labels and
// error messages come from ./catalog.ts, which the mock API uses too. One module, so a Hindi
// version can sit beside it later.
import { formatBps, type CommissionRules } from '../lib/commission'

// The rate field's hint, from the rules vendor-api sends (issue 351): "From 0% to 40%, like 12 or 12.5."
function rateHint(rules: CommissionRules): string {
  const span = `From 0% to ${formatBps(rules.max_bps)}`
  if (rules.decimals === 0) return `${span}, in whole numbers, like 12.`
  if (rules.decimals === 1) return `${span}, like 12 or 12.5. One decimal at most.`
  return `${span}, like 12 or 12.5.`
}

const partnersEmail = 'partners@shazlo.store'

export const storeCopy = {
  partnersEmail,
  optional: '(optional)',

  // ---- the topic forms, shared by sign-up and Store details ---------------------------------
  errorSummary: {
    title: 'Some answers need fixing',
  },
  brand: {
    storeName: 'Store name',
    storeNameHint: 'The name shoppers see. Use the name on your labels and Instagram.',
    storeNameFixed: 'Ask us to change it',
    sells: 'Who do you sell for?',
    city: 'City or area you ship from',
    cityHint: 'Like Ahmedabad or Bandra, Mumbai.',
    link: 'Instagram or website (optional)',
    linkHint: 'Helps us see your work, like @kalki.studio or kalkistudio.in.',
  },
  contact: {
    name: 'Your name',
    nameHint: 'The person we should talk to.',
    phone: 'Mobile number',
    phoneHint: 'An Indian mobile number, like 98250 12345.',
    email: 'Email',
    emailHint: 'We send our decision and your sign-in link here.',
  },
  delivery: {
    mode: 'Who delivers your orders?',
    pickup: 'Pickup address',
    pickupHint: 'Where our delivery partner collects your orders.',
    line1: 'House or shop number, building and street',
    area: 'Area',
    city: 'City',
    pin: 'PIN code',
    areas: 'Where do you deliver?',
    place: 'City or PIN code',
    placeHint: 'Add one at a time, like Surat or 395007.',
    addPlace: 'Add',
    removePlace: (place: string) => `Remove ${place}`,
    added: (places: string) => `Added ${places}.`,
    placesLabel: 'Places you deliver to',
    days: 'How long does delivery take?',
  },
  returns: {
    window: 'How long do shoppers have to return an order?',
    condition: 'Which returns do you accept?',
    refund: 'How soon do you refund?',
  },
  payment: {
    legend: 'How can shoppers pay when the order arrives?',
    hint: 'Choose at least one.',
  },
  payout: {
    method: 'Where should we send your money?',
    holder: 'Account holder name',
    holderHint: 'As the bank has it.',
    account: 'Account number',
    accountAgain: 'Account number again',
    accountAgainHint: 'Type it again so we know it is right.',
    accountNotKept: 'We do not keep the account number on this device. Type it again if you come back later.',
    ifsc: 'IFSC code',
    ifscHint: 'The 11-character code on your cheque book, like HDFC0001234.',
    ifscFound: (bank: string, branch: string) => `${bank}, ${branch}`,
    ifscNotListed: 'We do not know the bank for this code yet. Check it on your cheque book or bank app; you can still continue.',
    upi: 'UPI ID',
    upiHint: 'Like name@okhdfcbank.',
    accountMismatch: 'The account numbers do not match. Type the same number in both fields.',
    current: 'Now paid to',
    changeNote: {
      bank: 'For your safety we show only the last 4 digits. Enter the full details to change them.',
      upi: 'For your safety we show only part of your UPI ID. Enter all of it to change it.',
    },
    // Changing where the money goes asks for the owner's password again (vendor-api issue 381).
    password: 'Your Shazlo password',
    passwordHint: 'To keep your money safe, confirm it is you. We email your account address every time the payout changes.',
    passwordRequired: 'Enter your password to change where we send your money.',
    passwordWrong: 'That password is not right. Type the one you sign in with.',
    // Until a payout is saved, nothing can be added to the catalogue.
    neededTitle: 'Save these before you add products',
    neededBody: 'You can add products, one at a time or in bulk, once your payout details are saved.',
    neededStaff: 'The account owner needs to save the payout details first. Ask them to open Payouts.',
  },
  business: {
    legalName: 'Legal business name (optional)',
    legalNameHint: 'As it appears on your GST or bank papers.',
    gstin: 'GST number (optional)',
    gstinHint: '15 characters, like 24ABCDE1234F1Z6.',
  },
  // Sign-up's business step: every answer is needed. A seller below the GST threshold says so
  // rather than leaving the number blank.
  signupBusiness: {
    legalName: 'Legal business name',
    legalNameHint: 'As on your PAN, GST or bank papers. If you trade under your own name, write that.',
    gst: 'Is your business registered for GST?',
    gstYes: 'Yes',
    gstNo: 'No, not registered',
    gstNoHint: 'For sellers below the GST threshold, or exempt from GST.',
    gstin: 'GST number',
    gstinHint: '15 characters, like 24ABCDE1234F1Z6.',
  },
  terms: {
    commission: 'How should we set your commission?',
    propose: 'Propose a rate',
    team: 'Agree it with the Shazlo team',
    teamHint: 'If you have agreed a rate with us already, or want to talk it through.',
    rate: 'Rate you propose, in %',
    rateHint: (rules: CommissionRules) => rateHint(rules),
    agreements: 'Agreements',
    sellerTerms: 'I agree to the',
    sellerTermsLink: 'seller terms',
    sellerTermsHref: 'https://shazlo.store/seller-terms',
    priceRule: 'My price on Shazlo will never be higher than my price anywhere else — my website, shop or other apps.',
  },

  // ---- summary rows (Store details cards and Check your answers) ------------------------------
  rows: {
    storeName: 'Store name',
    sells: 'Sells',
    city: 'Ships from',
    link: 'Instagram or website',
    name: 'Name',
    phone: 'Mobile number',
    email: 'Email',
    deliveryMode: 'Who delivers',
    pickup: 'Pickup address',
    areas: 'Delivers to',
    days: 'Delivery time',
    window: 'Returns',
    condition: 'Returns accepted',
    refund: 'Refund time',
    payment: 'Pay on delivery',
    paidTo: 'Paid to',
    holder: 'Account holder',
    ifsc: 'IFSC code',
    upi: 'UPI ID',
    legalName: 'Legal business name',
    gstin: 'GST number',
    commission: 'Commission you propose',
    sellerTerms: 'Seller terms',
    priceRule: 'Price rule',
    notAdded: 'Not added',
    notRegistered: 'Not registered for GST',
    notAnswered: 'Not answered yet',
    agreed: 'Agreed',
    noProposal: 'None. Our team will agree a rate with you.',
  },
  change: 'Change',

  // ---- Store details summary (/store/details) --------------------------------------------------
  page: {
    title: 'Store details',
    subtitle: 'How you deliver, take returns and get paid. Shoppers see your delivery and returns on every product.',
    loading: 'Loading your store details',
    loadError: 'We could not load your store details',
    // vendor-api without the store-details routes yet.
    unavailable: 'Store details are not available yet',
    unavailableBody: `To change your delivery, returns or payouts before then, write to ${partnersEmail}.`,
    retry: 'Try again',
    todo: 'To do',
    missingTitle: 'Finish these before you can send products for review',
    notAddedYet: 'Not added yet.',
    saved: (topic: string) => `${topic} saved`,
    nowComplete: 'Your store details are complete. You can send products for review.',
    business: 'Business details',
  },

  // ---- one topic (/store/details/:section) -------------------------------------------------------
  section: {
    back: 'Back to Store details',
    save: 'Save',
    saving: 'Saving…',
    failed: 'Your changes did not save. Try again.',
    unknownTitle: 'We could not find that part of your store details',
    unknownBody: 'Go back to Store details and choose what to change.',
    ownerOnly: 'Only the account owner can change this',
    ownerOnlyBody: 'Only the owner of this seller account can change where payouts go and the business details. Ask them if something here is wrong.',
    intro: {
      brand: 'Who you sell for and where you ship from.',
      contact: 'Who we talk to about orders, payouts and reviews.',
      delivery: 'How orders get to shoppers.',
      returns: 'Shoppers see this on every product before they buy.',
      payment: 'Shoppers can always pay online. Choose what they can also do on delivery.',
      payout: 'Where we send the money from your sales.',
      business: 'Optional. We print these on your invoices.',
    },
  },

  // ---- commission (spec §6, seller column) ---------------------------------------------------
  commission: {
    title: 'Commission',
    notSet: 'Not agreed yet. Propose a rate, or our team will set it with you.',
    notSetStaff: 'Not agreed yet.',
    proposed: (bps: number) => `You proposed ${formatBps(bps)}. Waiting for Shazlo.`,
    agreed: (bps: number) => `${formatBps(bps)} of each sale.`,
    stillAgreed: (bps: number) => `Your rate stays at ${formatBps(bps)} of each sale until Shazlo agrees a new one.`,
    sentBack: 'Shazlo sent your proposal back.',
    sentBackWithRate: (bps: number) => `Shazlo sent your proposal of ${formatBps(bps)} back.`,
    note: 'Note from Shazlo',
    proposeAgain: 'Propose a different rate, or write to us to talk it through.',
    askDifferent: 'Ask for a different rate',
    field: 'Rate you propose, in %',
    fieldHint: (rules: CommissionRules) => rateHint(rules),
    send: 'Send proposal',
    sending: 'Sending…',
    cancel: 'Cancel',
    sent: 'Proposal sent. We usually reply within 2 working days.',
    failed: 'Your proposal did not send. Try again.',
    unavailable: `Proposing a rate here is not available yet. Write to ${partnersEmail} and we will agree it with you.`,
    noDefault: 'There is no standard rate: each brand agrees its own.',
  },
} as const
