// Every Shazlo One screen and every page of the Vendors module (demo data).

export const shellScreens = [
  { name: 'home', path: '/', heading: /^Good (morning|afternoon|evening)/ },
  { name: 'admins and roles', path: '/admins', heading: 'Admins & roles' },
  { name: 'change password', path: '/change-password', heading: /password/i },
  { name: 'not found', path: '/nowhere', heading: /./ },
]

export const moduleScreens = [
  { name: 'dashboard', path: '/dashboard' },
  { name: 'review queue', path: '/queue' },
  { name: 'vendor list', path: '/vendors' },
  { name: 'publishing', path: '/publishing' },
  { name: 'orders', path: '/orders' },
  { name: 'an order', path: '/orders', open: 'a[href*="/orders/0a0d"]' },
  { name: 'a product review', path: '/queue', open: 'a[href*="/review/product/"]' },
  { name: 'a brand page review', path: '/queue', open: 'a[href*="/review/brand/"]' },
  { name: 'a vendor', path: '/vendors', open: 'a[href*="/vendors/"]' },
]
