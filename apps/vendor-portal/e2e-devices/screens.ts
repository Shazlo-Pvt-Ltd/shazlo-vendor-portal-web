// Every seller screen, by address and heading (demo mode).

export const signedOut = [
  { name: 'sign in', path: '/login', heading: 'Sign in to your seller account' },
  { name: 'apply', path: '/signup', heading: 'Apply to sell' },
  { name: 'set password', path: '/set-password#token=invite-kalki-demo', heading: 'Set your password' },
  { name: 'forgot password', path: '/forgot-password', heading: 'Reset your password' },
  { name: 'confirm email', path: '/verify-email#token=not-a-real-token', heading: 'Confirm your email' },
  { name: 'used email link', path: '/verify-email', heading: 'This link has expired or was already used' },
]

export const signedIn = [
  { name: 'home', path: '/', heading: /^Home$/ },
  { name: 'brand page', path: '/brand', heading: /^Brand page$/ },
  { name: 'products', path: '/products', heading: /^Products$/ },
  { name: 'review status', path: '/review', heading: /^Review status$/ },
  { name: 'store', path: '/store', heading: /^Store$/ },
  { name: 'store details', path: '/store/details', heading: /^Store details$/ },
  { name: 'store: delivery', path: '/store/details/delivery', heading: /^Delivery$/ },
  { name: 'store: returns', path: '/store/details/returns', heading: /^Returns$/ },
  { name: 'store: business details', path: '/store/details/business', heading: /^Business details$/ },
  { name: 'payouts', path: '/payouts', heading: /^Payouts$/ },
  { name: 'account', path: '/account', heading: /^Account$/ },
  { name: 'change password', path: '/account/password', heading: /^Change password$/ },
  { name: 'help', path: '/help', heading: /^Help & support$/ },
  { name: 'team', path: '/team', heading: /^Team$/ },
  { name: 'orders', path: '/orders', heading: /^Orders$/ },
  // The demo seed's order ids are fixed (src/mocks/orders.ts).
  { name: 'one order', path: '/orders/00000000-0000-4000-9000-000000000001', heading: /^Order SZ-10231$/ },
]
